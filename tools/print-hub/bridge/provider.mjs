import { z } from 'zod';

const proposal = z.strictObject({
  positionId: z.string(),
  quantity: z.number().int().positive().max(999999999).optional(),
  material: z.string().trim().min(1).max(120).optional(),
  cut: z.enum(['yes', 'no']).optional(),
}).refine(value => value.quantity !== undefined || value.material !== undefined || value.cut !== undefined);

export async function collectSuggestions(positions, provider) {
  // The desktop flow runs in manual mode. Tests or a later explicitly configured
  // provider receive only measurements and question types.
  if (!provider) return;
  const parsed = z.array(proposal).safeParse(await provider(positions.map(({binding,method,widthMm,heightMm,issues}) =>
    ({ positionId:binding.positionId,method,widthMm,heightMm,questions:issues.map(issue => issue.kind) }))));
  if (!parsed.success) throw Error('Некорректный формат предложений разбора.');
  const byId = new Map(positions.map(position => [position.binding.positionId,position]));
  for (const suggestion of parsed.data) {
    const position = byId.get(suggestion.positionId);
    if (!position || position.suggestion) throw Error('Предложение не привязано к уникальной позиции снимка.');
    position.suggestion = suggestion;
  }
}
