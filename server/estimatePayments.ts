import { z } from 'zod';
import { estimatePaymentTriggers } from './workspaceModel.js';

export const paymentTriggerSchema = z.enum(
  Object.keys(estimatePaymentTriggers) as [
    keyof typeof estimatePaymentTriggers,
    ...(keyof typeof estimatePaymentTriggers)[],
  ],
);
export const defaultPaymentTermsSchema = z
  .array(
    z.strictObject({
      id: z.uuid(),
      name: z.string().trim().min(1).max(160),
      value: z.int().min(1).max(10000),
      paymentTrigger: paymentTriggerSchema,
    }),
  )
  .max(24);
export function validDefaultPaymentTerms(value: unknown) {
  const parsed = defaultPaymentTermsSchema.safeParse(value);
  return (
    parsed.success &&
    new Set(parsed.data.map((term) => term.id)).size === parsed.data.length &&
    parsed.data.reduce((total, term) => total + term.value, 0) === 10000
  );
}
