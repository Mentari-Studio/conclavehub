import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { PRESETS } from '../web/public/conclavehub/character/presets.js';
import {
  AgentStoreError,
  agentDir,
  getAgent,
  readJsonFile,
  saveAgent,
  serialized,
  writeFileAtomic,
} from './agent-store.js';

export const CHARACTER_FILE = 'character.json';
/** The small version a meeting tile plays, kept for clients that cannot draw one. A cache: the web makes it again. */
export const MEETING_CHARACTER_FILE = 'meeting-character.json';
export const MeetingAsset = z.enum(['sheet', 'room']);
export const CharacterAsset = z.enum(['sheet', 'room', 'still']);
type Asset = z.infer<typeof CharacterAsset>;
const KIB = 1024;
const limits = { sheet: 2 * KIB * KIB, room: 100 * KIB, still: 100 * KIB };
export const CHARACTER_BODY_LIMIT = 3 * KIB * KIB + 128 * KIB;
const dimensions = { sheet: [2048, 4096], room: [400, 400], still: [256, 256] };

export const CharacterRecipeSchema = z
  .object(Object.fromEntries(Object.entries(PRESETS).map(([part, values]) => [part, z.enum(values)])))
  .strict()
  .refine(({ d1, d2, d3 }) => new Set([d1, d2, d3]).size === 3, 'Desk items must be different');
export type CharacterRecipe = z.infer<typeof CharacterRecipeSchema>;

const positive = z.number().int().min(1).max(400);
const offset = z.number().int().min(-400).max(400);
const savedPart = z
  .tuple([z.number().int().min(0).max(2047), z.number().int().min(0).max(4095), positive, positive, offset, offset])
  .nullable();
// Meeting camera: a 1000 wide view, and positions on whole pixels of a picture drawn below 1 pixel per unit.
const range = (min: number, max: number) => z.number().min(min).max(max);
const meetingPart = z
  .tuple([range(0, 2048), range(0, 16_384), range(0, 1000), range(0, 400), range(-1000, 1000), range(-400, 400)])
  .nullable();

function layoutShape(part: typeof savedPart) {
  const frames = (length: number) => z.array(part).length(length);
  return {
    body: part,
    desk: part,
    lap: part,
    heads: z
      .array(
        z
          .object({
            f: part,
            k: part,
            b: part,
            e: z.object({ l: part, r: part, d: part, u: part, h: part, x: part, y: part }).strict(),
            m: frames(4),
          })
          .strict()
      )
      .length(16),
    arm: z.tuple([
      z
        .object({
          rest: frames(1),
          type0: frames(8),
          type: frames(8),
          cheer0: frames(8),
          cheer: frames(10),
          chin0: frames(8),
          chin: frames(6),
        })
        .strict(),
      z
        .object({
          rest: frames(1),
          talk0: frames(8),
          talk: frames(12),
          type0: frames(8),
          type: frames(8),
          up0: frames(8),
          up: frames(10),
          cheer0: frames(8),
          cheer: frames(10),
        })
        .strict(),
    ]),
  };
}
const sized = (shape: z.ZodRawShape, max: number) =>
  z
    .object(shape)
    .strict()
    .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= max, 'Layout is too large');
const layout = sized(layoutShape(savedPart), 64 * KIB);
const meetingLayout = sized({ scale: range(0.1, 1), ...layoutShape(meetingPart) }, 128 * KIB);

function frameSize(bytes: Buffer, start: number, size: number, type: string): [number, number] | undefined {
  if (type === 'VP8 ' && size >= 10 && bytes[start] % 2 === 0 && bytes.readUIntBE(start + 3, 3) === 0x9d012a) {
    return [bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff];
  }
  if (type === 'VP8L' && size > 5 && bytes[start] === 0x2f && (bytes[start + 4] & 0xe0) === 0) {
    const bits = bytes.readUInt32LE(start + 1);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  return undefined;
}

function webpSize(bytes: Buffer): [number, number] | undefined {
  if (
    bytes.length < 25 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  )
    return;
  const type = bytes.toString('ascii', 12, 16);
  const size = bytes.readUInt32LE(16);
  if (type !== 'VP8X') {
    if (20 + size + (size % 2) === bytes.length) return frameSize(bytes, 20, size, type);
    return;
  }
  // Transparent atlas sheets use VP8X with an alpha chunk before the encoded image.
  if (size !== 10 || bytes.length < 38 || (bytes[20] & 2) !== 0) return;
  const width = bytes.readUIntLE(24, 3) + 1;
  const height = bytes.readUIntLE(27, 3) + 1;
  let found = false;
  let offset = 30;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > bytes.length) return;
    if (kind === 'VP8 ' || kind === 'VP8L') {
      const frame = frameSize(bytes, start, length, kind);
      if (found || frame?.[0] !== width || frame[1] !== height) return;
      found = true;
    }
  }
  if (found && offset === bytes.length) return [width, height];
  return undefined;
}

function webp(asset: Asset, [maxWidth, maxHeight] = dimensions[asset]) {
  return z
    .string()
    .min(1)
    .max(4 * Math.ceil(limits[asset] / 3))
    .superRefine((value, ctx) => {
      const bytes = Buffer.from(value, 'base64');
      const size = webpSize(bytes);
      if (
        bytes.length > limits[asset] ||
        bytes.toString('base64') !== value ||
        !size ||
        size[0] < 1 ||
        size[1] < 1 ||
        size[0] > maxWidth ||
        size[1] > maxHeight
      ) {
        ctx.addIssue({ code: 'custom', message: `Invalid ${asset} WebP` });
      }
    });
}

export const CharacterSchema = z
  .object({
    recipe: CharacterRecipeSchema,
    layout,
    sheet: webp('sheet'),
    room: webp('room'),
    still: webp('still'),
  })
  .strict();
type Character = z.infer<typeof CharacterSchema>;

export const MeetingCharacterSchema = z
  .object({
    /** The web's short hash of what the pictures were drawn from. */
    key: z.string().regex(/^[a-f0-9]{16}$/),
    recipe: CharacterRecipeSchema,
    layout: meetingLayout,
    sheet: webp('sheet', [768, 4096]),
    room: webp('room', [375, 150]),
  })
  .strict();

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = (value: string) => hash(Buffer.from(value, 'base64'));
const metadata = (character: Character) => ({
  recipe: character.recipe,
  layout: character.layout,
  hash: hash(JSON.stringify(character.recipe)),
  assets: Object.fromEntries(CharacterAsset.options.map((name) => [name, digest(character[name])])),
});

async function read(id: string) {
  const agent = await getAgent(id);
  if (!agent) throw new AgentStoreError(`Agent "${id}" not found`, 'not_found');
  const path = join(agentDir(id), CHARACTER_FILE);
  const raw = await readJsonFile(path);
  return { agent, path, character: raw === undefined ? null : CharacterSchema.parse(raw) };
}

export async function getCharacter(id: string) {
  const { character } = await read(id);
  return character && metadata(character);
}

export async function getCharacterImage(id: string, name: Asset, version: string) {
  const { character } = await read(id);
  if (!character) throw new AgentStoreError('Character image not found', 'not_found');
  const bytes = Buffer.from(character[name], 'base64');
  if (hash(bytes) !== version) throw new AgentStoreError('Character image not found', 'not_found');
  return bytes;
}

export function saveCharacter(id: string, body: unknown) {
  return serialized(async () => {
    const { agent, path, character: previous } = await read(id);
    const character = CharacterSchema.parse(body);
    const data = metadata(character);
    const avatar = `character:${data.assets.still}`;
    await writeFileAtomic(path, JSON.stringify(character));
    const select = !previous || agent.avatar?.startsWith('character:');
    if (select) {
      try {
        saveAgent({ ...agent, avatar, updatedAt: Date.now() });
      } catch (err) {
        if (previous) await writeFileAtomic(path, JSON.stringify(previous));
        else await fs.unlink(path);
        throw err;
      }
    }
    return { ...data, avatar: select ? avatar : agent.avatar };
  });
}

export function deleteCharacter(id: string) {
  return serialized(async () => {
    const { agent, path, character } = await read(id);
    if (!character) return;
    if (agent.avatar?.startsWith('character:')) saveAgent({ ...agent, avatar: undefined, updatedAt: Date.now() });
    try {
      await fs.unlink(path);
    } catch (err) {
      if (agent.avatar?.startsWith('character:')) saveAgent(agent);
      throw err;
    }
  });
}

async function readMeeting(id: string) {
  if (!(await getAgent(id))) throw new AgentStoreError(`Agent "${id}" not found`, 'not_found');
  return readMeetingFile(join(agentDir(id), MEETING_CHARACTER_FILE));
}

async function readMeetingFile(path: string) {
  // A cache: a file that no longer fits is made again, not an error.
  const stored = MeetingCharacterSchema.safeParse(await readJsonFile(path).catch(() => undefined));
  return { path, character: stored.success ? stored.data : null };
}

const meetingMetadata = ({ key, recipe, layout, sheet, room }: z.infer<typeof MeetingCharacterSchema>) => ({
  key,
  recipe,
  layout,
  hash: hash(JSON.stringify(recipe)),
  assets: { sheet: digest(sheet), room: digest(room) },
});

export async function getMeetingCharacter(id: string) {
  const { character } = await readMeeting(id);
  return character && meetingMetadata(character);
}

export async function getMeetingCharacterImage(id: string, name: z.infer<typeof MeetingAsset>, version: string) {
  return meetingImage((await readMeeting(id)).character, name, version);
}

function meetingImage(
  character: z.infer<typeof MeetingCharacterSchema> | null,
  name: z.infer<typeof MeetingAsset>,
  version: string
) {
  const bytes = character && Buffer.from(character[name], 'base64');
  if (!bytes || hash(bytes) !== version) throw new AgentStoreError('Character image not found', 'not_found');
  return bytes;
}

/** Never the agent's avatar: that is only ever the user's choice. */
export function saveMeetingCharacter(id: string, body: unknown) {
  return serialized(async () => {
    const { path } = await readMeeting(id);
    const character = MeetingCharacterSchema.parse(body);
    await writeFileAtomic(path, JSON.stringify(character));
    return meetingMetadata(character);
  });
}

function userCharacterPath(username: string): string {
  const safe = username.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'user';
  return join(dirname(agentDir('a')), '..', 'user-characters', safe, CHARACTER_FILE);
}

async function readUser(username: string) {
  const path = userCharacterPath(username);
  const raw = await readJsonFile(path);
  return { path, character: raw === undefined ? null : CharacterSchema.parse(raw) };
}

export async function getUserCharacter(username: string) {
  const { character } = await readUser(username);
  return character && metadata(character);
}

export async function getUserCharacterImage(username: string, name: Asset, version: string) {
  const { character } = await readUser(username);
  if (!character) throw new AgentStoreError('Character image not found', 'not_found');
  const bytes = Buffer.from(character[name], 'base64');
  if (hash(bytes) !== version) throw new AgentStoreError('Character image not found', 'not_found');
  return bytes;
}

export function saveUserCharacter(username: string, body: unknown) {
  return serialized(async () => {
    const path = userCharacterPath(username);
    const character = CharacterSchema.parse(body);
    const data = metadata(character);
    await writeFileAtomic(path, JSON.stringify(character));
    return data;
  });
}

const userMeetingPath = (username: string) => join(dirname(userCharacterPath(username)), MEETING_CHARACTER_FILE);

export async function getUserMeetingCharacter(username: string) {
  const { character } = await readMeetingFile(userMeetingPath(username));
  return character && meetingMetadata(character);
}

export async function getUserMeetingCharacterImage(
  username: string,
  name: z.infer<typeof MeetingAsset>,
  version: string
) {
  return meetingImage((await readMeetingFile(userMeetingPath(username))).character, name, version);
}

export function saveUserMeetingCharacter(username: string, body: unknown) {
  return serialized(async () => {
    const character = MeetingCharacterSchema.parse(body);
    await writeFileAtomic(userMeetingPath(username), JSON.stringify(character));
    return meetingMetadata(character);
  });
}

export function deleteUserCharacter(username: string) {
  return serialized(async () => {
    const { path, character } = await readUser(username);
    if (!character) return;
    try {
      await fs.unlink(path);
    } catch {
      /* already removed */
    }
  });
}
