import webpush from 'web-push';
import { z } from 'zod';

// Accept only browser push providers, never arbitrary server-side URLs.
export function isPushEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(url.hostname) ||
       url.hostname.endsWith('.push.services.mozilla.com') || url.hostname.endsWith('.notify.windows.com'));
  } catch { return false; }
}

export function registerChatNotifications(app, {
  supabase, messageAuth, messageActor, messageAssignment, loadAssignmentsMeta,
  getEffectiveAssignStatus, wrap, db, parse, HttpError, push = webpush
}) {
  let configPromise;
  async function configuration() {
    if (!configPromise) configPromise = (async () => {
      let config = db(await supabase.from('web_push_config').select('public_key,private_key').eq('id',true).maybeSingle());
      if (!config) {
        const keys = push.generateVAPIDKeys();
        db(await supabase.from('web_push_config').upsert({id:true,public_key:keys.publicKey,private_key:keys.privateKey}, {onConflict:'id',ignoreDuplicates:true}));
        config = db(await supabase.from('web_push_config').select('public_key,private_key').eq('id',true).single());
      }
      return config;
    })().catch(error => { configPromise = null; throw error; });
    return configPromise;
  }
  const owner = actor => actor.role === 'client' ? 'client_id' : 'partner_id';
  const subscriptionSchema = z.object({
    endpoint:z.string().max(4096).refine(isPushEndpoint,'Unsupported push service'),
    keys:z.object({p256dh:z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/).min(80).max(128),auth:z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/).min(20).max(64)})
  });
  app.get('/api/chat/push/config', messageAuth, wrap(async (req,res) => {
    await messageActor(req);
    const config = await configuration();
    res.set('Cache-Control','no-store').json({publicKey:config.public_key});
  }));
  app.post('/api/chat/push/subscriptions', messageAuth, wrap(async (req,res) => {
    const actor = await messageActor(req);
    const subscription = parse(subscriptionSchema,req.body);
    await configuration();
    db(await supabase.from('web_push_subscriptions').upsert({
      endpoint:subscription.endpoint, client_id:actor.role === 'client' ? actor.id : null,
      partner_id:actor.role === 'partner' ? actor.id : null,
      p256dh:subscription.keys.p256dh, auth:subscription.keys.auth, updated_at:new Date().toISOString()
    },{onConflict:'endpoint'}));
    res.json({success:true});
  }));
  app.delete('/api/chat/push/subscriptions', messageAuth, wrap(async (req,res) => {
    const actor = await messageActor(req);
    const {endpoint} = parse(z.object({endpoint:z.string().max(4096)}),req.body);
    db(await supabase.from('web_push_subscriptions').delete().eq('endpoint',endpoint).eq(owner(actor),actor.id));
    res.json({success:true});
  }));
  app.get('/api/chat/inbox', messageAuth, wrap(async (req,res) => {
    const actor = await messageActor(req);
    const rows = db(await supabase.from('order_assignments')
      .select('id,partner_id,status,order_id,users!partner_id(full_name,profile_photo_url),cart_requests!inner(client_id,status,clients!client_id(name,profile_photo_url))')
      .eq(actor.role === 'client' ? 'cart_requests.client_id' : 'partner_id',actor.id));
    const meta = await loadAssignmentsMeta();
    const active = rows.filter(row => getEffectiveAssignStatus(row,meta[row.id] || {}) === 'in_progress' &&
      !['closed','cancelled'].includes(row.cart_requests.status) && !meta[row.id]?.cancelled_by_client && !meta._orders?.[row.order_id]?.cancelled);
    if (!active.length) return res.json({data:[]});
    const summaries = db(await supabase.rpc('order_chat_summaries',{assignment_ids:active.map(row=>row.id),actor_role:actor.role}));
    const summaryMap = new Map(summaries.map(summary=>[summary.assignment_id,summary]));
    res.set('Cache-Control','no-store').json({data:active.map(row=>{
      const person = actor.role === 'client' ? row.users : row.cart_requests.clients;
      return {...summaryMap.get(row.id),assignment_id:row.id,name:person?.full_name || person?.name || 'Contact',avatar:person?.profile_photo_url || ''};
    })});
  }));
  app.post('/api/assignments/:id/messages/read', messageAuth, wrap(async (req,res) => {
    const actor = await messageActor(req);
    await messageAssignment(req.params.id,actor);
    const {ids} = parse(z.object({ids:z.array(z.string().uuid()).min(1).max(200)}),req.body);
    // Acknowledge exactly the messages rendered, not newer messages arriving concurrently.
    db(await supabase.from('order_messages').update({read_at:new Date().toISOString()})
      .eq('assignment_id',req.params.id).neq('sender_role',actor.role).is('read_at',null).in('id',ids));
    res.json({success:true});
  }));

  return async function notifyMessage(assignment, sender, message) {
    const recipientRole = sender.role === 'client' ? 'partner' : 'client';
    const recipientId = recipientRole === 'client' ? assignment.cart_requests.client_id : assignment.partner_id;
    const subscriptions = db(await supabase.from('web_push_subscriptions').select('endpoint,p256dh,auth')
      .eq(recipientRole === 'client' ? 'client_id' : 'partner_id',recipientId));
    if (!subscriptions.length) return;
    const config = await configuration();
    const senderRow = db(await supabase.from(sender.role === 'client' ? 'clients' : 'users')
      .select(sender.role === 'client' ? 'name' : 'full_name').eq('id',sender.id).maybeSingle());
    const dashboard = recipientRole === 'client' ? 'client-dashboard.html' : 'dashboard.html';
    const payload = JSON.stringify({type:'order-message',assignmentId:assignment.id,messageId:message.id,
      recipientId,recipientRole,title:senderRow?.name || senderRow?.full_name || 'New message',
      body:message.message.slice(0,160),url:'/' + dashboard + '?chat=' + encodeURIComponent(assignment.id)});
    await Promise.allSettled(subscriptions.map(async subscription => {
      if (!isPushEndpoint(subscription.endpoint)) return;
      try {
        await push.sendNotification({endpoint:subscription.endpoint,keys:{p256dh:subscription.p256dh,auth:subscription.auth}},payload,{
          TTL:3600,urgency:'high',timeout:8000,
          vapidDetails:{subject:'mailto:support@interagood.in',publicKey:config.public_key,privateKey:config.private_key}
        });
      } catch (error) {
        if ([404,410].includes(error.statusCode)) {
          db(await supabase.from('web_push_subscriptions').delete().eq('endpoint',subscription.endpoint));
        } else console.warn('[chat push] Delivery failed',error.statusCode || 'network error');
      }
    }));
  };
}
