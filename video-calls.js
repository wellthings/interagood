import agora from 'agora-token';
import { z } from 'zod';

export function registerVideoCalls(app, { supabase, auth, getClient, loadAssignmentsMeta, getEffectiveAssignStatus, wrap, db, parse, HttpError }) {
  const table = () => supabase.from('assignment_video_calls');
  const fields = 'id,assignment_id,client_id,partner_id,caller,status,expires_at,media_type';
  const uuid = (value) => parse(z.string().uuid(), value);
  const credentials = () => {
    const { AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: certificate } = process.env;
    if (!appId || !certificate) throw new HttpError(503, 'Video calling is not configured.');
    return { appId, certificate };
  };

  async function assignment(id, role, actor) {
    const row = db(await supabase.from('order_assignments')
      .select('id,partner_id,status,order_id,cart_requests!inner(client_id,status)')
      .eq('id', id).eq(role === 'client' ? 'cart_requests.client_id' : 'partner_id', actor).maybeSingle());
    if (!row) throw new HttpError(404, 'Assignment not found.');
    const meta = await loadAssignmentsMeta();
    const entry = meta[id] || {};
    if (getEffectiveAssignStatus(row, entry) !== 'in_progress') throw new HttpError(409, 'Contact tools open after the professional accepts this order.');
    if (!row.partner_id || ['closed','cancelled'].includes(row.cart_requests.status) || entry.cancelled_by_client ||
        meta._orders?.[row.order_id]?.cancelled || getEffectiveAssignStatus(row, entry) !== 'in_progress') {
      throw new HttpError(409, 'Video calls require an accepted assignment.');
    }
    return row;
  }

  for (const role of ['client','partner']) {
    const path = role === 'client' ? '/api/client/video-calls' : '/api/users/:uuid/video-calls';
    const middleware = role === 'client' ? [] : [auth];
    const owner = role === 'client' ? 'client_id' : 'partner_id';
    const actorId = async (req) => role === 'client' ? (await getClient(req)).id : req.auth.sub;
    app.get(path, ...middleware, wrap(async (req, res) => {
      const actor = await actorId(req);
      const call = db(await table().select(fields).eq(owner, actor).neq('status','ended').gt('expires_at', new Date().toISOString()).maybeSingle());
      res.set('Cache-Control','no-store').json({ call });
    }));
    app.post(path, ...middleware, wrap(async (req, res) => {
      const actor = await actorId(req);
      const mediaType = parse(z.enum(['audio', 'video']).default('video'), req.body.media_type);
      credentials();
      const row = await assignment(uuid(req.body.assignment_id), role, actor);
      db(await table().update({ status: 'ended' }).neq('status','ended').lte('expires_at', new Date().toISOString()));
      const result = await table().insert({ assignment_id: row.id, client_id: row.cart_requests.client_id, partner_id: row.partner_id, caller: role, media_type: mediaType }).select(fields).single();
      if (result.error?.code === '23505') throw new HttpError(409, 'A participant is already in a call.');
      res.json({ call: db(result) });
    }));
    app.post(path + '/:id/:action', ...middleware, wrap(async (req, res) => {
      const actor = await actorId(req);
      const id = uuid(req.params.id);
      const action = parse(z.enum(['end','accept','token']), req.params.action);
      const owned = () => table().update({ status: 'ended' }).eq('id',id).eq(owner,actor);
      if (action === 'end') {
        db(await owned());
        return res.json({ success: true });
      }
      const now = new Date().toISOString();
      const call = db(await table().select(fields).eq('id',id).eq(owner,actor).gt('expires_at',now).maybeSingle());
      if (!call || call.status === 'ended') throw new HttpError(409,'Call ended.');
      const row = await assignment(call.assignment_id, role, actor);
      if (row.partner_id !== call.partner_id || row.cart_requests.client_id !== call.client_id) throw new HttpError(409,'Assignment changed.');
      if (action === 'accept') {
        if (call.caller === role) throw new HttpError(403,'Only the recipient can answer.');
        const updated = db(await table().update({ status:'active', expires_at: new Date(Date.now()+3600000).toISOString() })
          .eq('id',id).eq('status','ringing').gt('expires_at',now).select(fields).maybeSingle());
        if (!updated) throw new HttpError(409,'Call is no longer ringing.');
        return res.json({ call: updated });
      }
      if (call.status !== 'active') throw new HttpError(409,'Call must be accepted first.');
      const { appId, certificate } = credentials();
      const uid = role === 'client' ? 1 : 2;
      const ttl = Math.max(1, Math.min(300, Math.floor((Date.parse(call.expires_at)-Date.now())/1000)));
      const token = agora.RtcTokenBuilder.buildTokenWithUid(appId, certificate, id, uid, agora.RtcRole.PUBLISHER, ttl, ttl);
      res.set('Cache-Control','no-store').json({ appId, channel: id, uid, token });
    }));
  }
}
