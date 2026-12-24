/**
 * @fileoverview Ready-made habits for an agent's personality. Each one is a plain line in the same text the person
 * can edit by hand, so the switches and the text never disagree.
 */
export const TRAITS = [
  ['Short answers', 'Gets to the point.', 'Keep answers short. Lead with the result.'],
  ['Explain simply', 'No jargon, for people who do not code.', 'Explain in plain words. Avoid jargon.'],
  ['Ask first', 'Checks with you before a big change.', 'Ask before a big or hard-to-undo change.'],
  ['Show proof', 'Says how it checked its work.', 'Say how you checked your work, with real output.'],
];
const HEADING = '**Habits**';

export const hasTrait = (text, line) => text.split('\n').some((l) => l.trim() === '- ' + line);

export function withTrait(text, line, on) {
  if (hasTrait(text, line) === on) return text;
  const lines = text.trimEnd().split('\n');
  const at = lines.indexOf(HEADING);
  if (on) {
    if (at < 0) return [text.trimEnd(), `${HEADING}\n- ${line}`].filter(Boolean).join('\n\n');
    lines.splice(at + 1, 0, '- ' + line);
    return lines.join('\n');
  }
  const kept = lines.filter((l) => l.trim() !== '- ' + line);
  const h = kept.indexOf(HEADING);
  if (h >= 0 && !kept[h + 1]?.trim().startsWith('- ')) kept.splice(h, 1);
  return kept.join('\n').trimEnd();
}
