import { z } from 'zod';

export const supplierTagsSchema = z.array(
  z.string().transform(value => value.trim().replace(/\s+/gu, ' '))
    .pipe(z.string().min(1, 'Tag cannot be empty').max(40, 'Each tag can have up to 40 characters'))
).min(5, 'Add at least 5 tags').max(50, 'You can add up to 50 tags')
  .refine(tags => new Set(tags.map(tag => tag.toLowerCase())).size === tags.length, 'Duplicate tags are not allowed');

export function registerSupplierTags(app, {auth, wrap, getUser, updateUser, parse, HttpError}) {
  app.patch('/api/users/:uuid/supplier-tags', auth, wrap(async (req,res) => {
    const user = await getUser(req.params.uuid);
    if (user.role !== 'supplier') throw new HttpError(403, 'Tags are only available for suppliers.');
    if (user.kyc_status !== 'approved') throw new HttpError(409, 'Add tags in your business profile before verification.');
    const {supplier_tags} = parse(z.object({supplier_tags:supplierTagsSchema}), req.body);
    await updateUser(user.id, {supplier_tags});
    res.json({success:true,supplier_tags});
  }));
}
