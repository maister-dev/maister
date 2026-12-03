export type RecordingMediaType = "video/webm" | "video/mp4";
export type RecordingCodec = "vp8" | "vp9" | "avc1" | "avc3";
export const RECORDING_PILOT_MAX_BYTES = 8 * 1024 * 1024;
export const RECORDING_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNKED_RECORDING_BYTES = 250 * 1024 * 1024;

type Element = { id: number; offset: number; end: number };
type StreamElement = Element & { start: number };
type ReadRecordingChunk = (ordinal: number) => Promise<Uint8Array>;

const EBML_HEADER = 0x1a45dfa3;
const WEBM_SEGMENT = 0x18538067;
const WEBM_TRACKS = 0x1654ae6b;
const WEBM_CLUSTER = 0x1f43b675;
const WEBM_CUES = 0x1c53bb6b;
const MAX_WEBM_ELEMENTS = 262_144;

export class InvalidRecording extends Error {
  constructor() {
    super("The recording is incomplete or has an unsupported codec");
    this.name = "InvalidRecording";
  }
}

function vintLength(first: number | undefined, keepMarker: boolean): number {
  if (first === undefined || first === 0) throw new InvalidRecording();
  const length = Math.clz32(first) - 23;
  if (keepMarker && length > 4) throw new InvalidRecording();
  return length;
}

function vint(bytes: Buffer, offset: number, end: number, keepMarker: boolean) {
  const first = bytes[offset];
  const length = vintLength(first, keepMarker);
  if (offset + length > end) throw new InvalidRecording();
  const marker = 1 << (8 - length);
  let value = BigInt(keepMarker ? first : first % marker);
  for (let i = offset + 1; i < offset + length; i++) value = value * 256n + BigInt(bytes[i]);
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || (!keepMarker && value === (1n << BigInt(7 * length)) - 1n))
    throw new InvalidRecording();
  return { value: Number(value), offset: offset + length };
}

function ebmlElements(bytes: Buffer, start: number, end: number): Element[] {
  const elements: Element[] = [];
  for (let cursor = start; cursor < end;) {
    if (elements.length >= 4096) throw new InvalidRecording();
    const id = vint(bytes, cursor, end, true);
    const size = vint(bytes, id.offset, end, false);
    const next = size.offset + size.value;
    if (next > end) throw new InvalidRecording();
    elements.push({ id: id.value, offset: size.offset, end: next });
    cursor = next;
  }
  return elements;
}

function webmCodec(bytes: Buffer): RecordingCodec {
  const [header, segment, ...trailing] = ebmlElements(bytes, 0, bytes.length);
  if (header?.id !== EBML_HEADER || segment?.id !== WEBM_SEGMENT || trailing.length)
    throw new InvalidRecording();
  assertWebmHeader(bytes.subarray(header.offset, header.end));
  const content = ebmlElements(bytes, segment.offset, segment.end);
  const tracks = content.find(({ id }) => id === WEBM_TRACKS);
  if (!tracks || !content.some(({ id }) => id === WEBM_CLUSTER) || !content.some(({ id }) => id === WEBM_CUES))
    throw new InvalidRecording();
  return webmTrackCodec(bytes, tracks);
}

function assertWebmHeader(bytes: Buffer): void {
  const docType = ebmlElements(bytes, 0, bytes.length).find(({ id }) => id === 0x4282);
  if (!docType || bytes.toString("ascii", docType.offset, docType.end) !== "webm")
    throw new InvalidRecording();
}

function webmTrackCodec(bytes: Buffer, tracks: Element): RecordingCodec {
  for (const track of ebmlElements(bytes, tracks.offset, tracks.end).filter(({ id }) => id === 0xae)) {
    const fields = ebmlElements(bytes, track.offset, track.end);
    const type = fields.find(({ id }) => id === 0x83);
    const codec = fields.find(({ id }) => id === 0x86);
    if (!type || type.end !== type.offset + 1 || bytes[type.offset] !== 1 || !codec) continue;
    const selected = bytes.toString("ascii", codec.offset, codec.end);
    if (selected === "V_VP8") return "vp8";
    if (selected === "V_VP9") return "vp9";
  }
  throw new InvalidRecording();
}

function webmReader(total: number, readChunk: ReadRecordingChunk) {
  let position = 0;
  let currentOrdinal = -1;
  let current: Buffer = Buffer.alloc(0);
  let elementCount = 0;

  async function reach(offset: number): Promise<void> {
    const wanted = Math.floor(offset / RECORDING_CHUNK_BYTES);
    while (currentOrdinal < wanted) {
      const bytes = await readChunk(++currentOrdinal);
      const expected = Math.min(RECORDING_CHUNK_BYTES, total - currentOrdinal * RECORDING_CHUNK_BYTES);
      if (bytes.length !== expected) throw new InvalidRecording();
      current = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
  }

  async function take(length: number, limit: number): Promise<Buffer> {
    if (length > RECORDING_CHUNK_BYTES || position + length > limit) throw new InvalidRecording();
    if (!length) return Buffer.alloc(0);
    await reach(position);
    const start = position % RECORDING_CHUNK_BYTES;
    const head = current.subarray(start, start + length);
    if (head.length === length) {
      position += length;
      return head;
    }
    const joined = Buffer.alloc(length);
    head.copy(joined);
    await reach(position + length - 1);
    current.copy(joined, head.length, 0, length - head.length);
    position += length;
    return joined;
  }

  async function readVint(limit: number, keepMarker: boolean): Promise<number> {
    if (position >= limit) throw new InvalidRecording();
    await reach(position);
    const offset = position % RECORDING_CHUNK_BYTES;
    const length = vintLength(current[offset], keepMarker);
    return vint(await take(length, limit), 0, length, keepMarker).value;
  }

  async function* elements(limit: number): AsyncGenerator<StreamElement, void, unknown> {
    while (position < limit) {
      if (++elementCount > MAX_WEBM_ELEMENTS) throw new InvalidRecording();
      const start = position;
      const id = await readVint(limit, true);
      const size = await readVint(limit, false);
      if (size > limit - position) throw new InvalidRecording();
      const end = position + size;
      yield { id, start, offset: position, end };
      // Consume bytes even when the element payload is opaque to the parser.
      if (end > position) await reach(end - 1);
      position = end;
    }
  }

  async function unsigned(element: Element): Promise<bigint> {
    const length = element.end - element.offset;
    if (length < 1 || length > 8) throw new InvalidRecording();
    let result = 0n;
    for (const byte of await take(length, element.end)) result = (result << 8n) + BigInt(byte);
    return result;
  }

  return { elements, readVint, take, unsigned };
}

type WebmReader = ReturnType<typeof webmReader>;

async function validateWebmBlock(reader: WebmReader, block: Element): Promise<void> {
  // The track number must leave room for the timestamp, flags and frame data.
  if (await reader.readVint(block.end - 4, false) === 0) throw new InvalidRecording();
}

async function validateWebmCluster(reader: WebmReader, cluster: Element): Promise<void> {
  let timestamp = false;
  let blocks = 0;
  for await (const child of reader.elements(cluster.end)) {
    if (child.id === 0xe7) { // Timestamp
      if (timestamp) throw new InvalidRecording();
      await reader.unsigned(child);
      timestamp = true;
    }
    if (child.id === 0xa3) { // SimpleBlock
      await validateWebmBlock(reader, child);
      blocks++;
    }
    if (child.id === 0xa0) { // BlockGroup
      let block = false;
      for await (const item of reader.elements(child.end)) {
        if (item.id !== 0xa1) continue;
        if (block) throw new InvalidRecording();
        await validateWebmBlock(reader, item);
        block = true;
      }
      if (!block) throw new InvalidRecording();
      blocks++;
    }
  }
  if (!timestamp || !blocks) throw new InvalidRecording();
}

async function validateWebmCues(reader: WebmReader, cues: Element, clusters: ReadonlySet<bigint>): Promise<void> {
  let points = 0;
  for await (const point of reader.elements(cues.end)) {
    if (point.id !== 0xbb) continue; // CuePoint
    let time = false;
    let positions = 0;
    for await (const child of reader.elements(point.end)) {
      if (child.id === 0xb3) { // CueTime
        if (time) throw new InvalidRecording();
        await reader.unsigned(child);
        time = true;
      }
      if (child.id !== 0xb7) continue; // CueTrackPositions
      let track: bigint | undefined;
      let cluster: bigint | undefined;
      for await (const item of reader.elements(child.end)) {
        if (item.id === 0xf7) { // CueTrack
          if (track !== undefined) throw new InvalidRecording();
          track = await reader.unsigned(item);
        }
        if (item.id === 0xf1) { // CueClusterPosition, relative to the Segment payload
          if (cluster !== undefined) throw new InvalidRecording();
          cluster = await reader.unsigned(item);
        }
      }
      if (!track || cluster === undefined || !clusters.has(cluster)) throw new InvalidRecording();
      positions++;
    }
    if (!time || !positions) throw new InvalidRecording();
    points++;
  }
  if (!points) throw new InvalidRecording();
}

/** Walk the complete large WebM structure and verify that its terminal cues reference actual clusters. */
export async function validateLargeWebm(total: number, readChunk: ReadRecordingChunk): Promise<RecordingCodec> {
  if (!Number.isSafeInteger(total) || total <= RECORDING_PILOT_MAX_BYTES || total > MAX_CHUNKED_RECORDING_BYTES)
    throw new InvalidRecording();
  const reader = webmReader(total, readChunk);
  const elements = reader.elements(total);
  const header = (await elements.next()).value;
  if (!header || header.id !== EBML_HEADER) throw new InvalidRecording();
  assertWebmHeader(await reader.take(header.end - header.offset, header.end));
  const segment = (await elements.next()).value;
  if (!segment || segment.id !== WEBM_SEGMENT || segment.end !== total) throw new InvalidRecording();

  const clusters = new Set<bigint>();
  let codec: RecordingCodec | undefined;
  for await (const child of reader.elements(segment.end)) {
    if (child.id === WEBM_TRACKS) {
      if (codec) throw new InvalidRecording();
      const bytes = await reader.take(child.end - child.offset, child.end);
      codec = webmTrackCodec(bytes, { id: child.id, offset: 0, end: bytes.length });
    }
    if (child.id === WEBM_CLUSTER) {
      await validateWebmCluster(reader, child);
      clusters.add(BigInt(child.start - segment.offset));
    }
    if (child.id === WEBM_CUES) {
      if (!codec || child.end !== total || !clusters.size) throw new InvalidRecording();
      await validateWebmCues(reader, child, clusters);
      return codec;
    }
  }
  throw new InvalidRecording();
}

type Mp4Box = { name: string; offset: number; end: number };

function mp4Boxes(bytes: Buffer, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  for (let cursor = start; cursor < end;) {
    if (cursor + 8 > end || boxes.length >= 4096) throw new InvalidRecording();
    const length = bytes.readUInt32BE(cursor);
    const name = bytes.toString("ascii", cursor + 4, cursor + 8);
    if (length < 8 || cursor + length > end) throw new InvalidRecording();
    boxes.push({ name, offset: cursor + 8, end: cursor + length });
    cursor += length;
  }
  return boxes;
}

function mp4Codec(bytes: Buffer): RecordingCodec {
  const boxes = mp4Boxes(bytes, 0, bytes.length);
  const movie = boxes.find(({ name }) => name === "moov");
  if (boxes[0]?.name !== "ftyp" || !movie || !boxes.some(({ name, offset, end }) => name === "mdat" && offset < end))
    throw new InvalidRecording();
  const children = (box: Mp4Box) => mp4Boxes(bytes, box.offset, box.end);
  for (const track of children(movie).filter(({ name }) => name === "trak")) {
    const media = children(track).find(({ name }) => name === "mdia");
    if (!media) continue;
    const mediaBoxes = children(media);
    const handler = mediaBoxes.find(({ name }) => name === "hdlr");
    const info = mediaBoxes.find(({ name }) => name === "minf");
    if (!handler || handler.end < handler.offset + 12 || bytes.toString("ascii", handler.offset + 8, handler.offset + 12) !== "vide" || !info)
      continue;
    const table = children(info).find(({ name }) => name === "stbl");
    const description = table && children(table).find(({ name }) => name === "stsd");
    if (!description || description.offset + 8 > description.end) continue;
    const entries = mp4Boxes(bytes, description.offset + 8, description.end);
    if (entries.length !== bytes.readUInt32BE(description.offset + 4)) throw new InvalidRecording();
    const codec = entries.find(({ name, offset, end }) => (name === "avc1" || name === "avc3") && end - offset >= 78);
    if (codec?.name === "avc1" || codec?.name === "avc3") return codec.name;
  }
  throw new InvalidRecording();
}

export function recordingMediaTypeForPath(path: string): RecordingMediaType | null {
  if (/\.webm$/iu.test(path)) return "video/webm";
  if (/\.mp4$/iu.test(path)) return "video/mp4";
  return null;
}

export function isRecordingMediaType(value: string): value is RecordingMediaType {
  return value === "video/webm" || value === "video/mp4";
}

export function validateRecording(bytes: Buffer, type: RecordingMediaType): RecordingCodec {
  if (bytes.length > RECORDING_PILOT_MAX_BYTES || bytes.length < 32) throw new InvalidRecording();
  return type === "video/webm" ? webmCodec(bytes) : mp4Codec(bytes);
}
