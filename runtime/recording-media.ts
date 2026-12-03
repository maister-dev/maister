export type RecordingMediaType = "video/webm" | "video/mp4";
export type RecordingCodec = "vp8" | "vp9" | "avc1" | "avc3";
export const RECORDING_PILOT_MAX_BYTES = 8 * 1024 * 1024;
export const RECORDING_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNKED_RECORDING_BYTES = 250 * 1024 * 1024;

type Element = { id: number; offset: number; end: number };

export class InvalidRecording extends Error {
  constructor() {
    super("The recording is incomplete or has an unsupported codec");
    this.name = "InvalidRecording";
  }
}

function vint(bytes: Buffer, offset: number, end: number, keepMarker: boolean) {
  const first = bytes[offset];
  if (first === undefined || first === 0) throw new InvalidRecording();
  const length = Math.clz32(first) - 23;
  if (offset + length > end || (keepMarker && length > 4)) throw new InvalidRecording();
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
  if (header?.id !== 0x1a45dfa3 || segment?.id !== 0x18538067 || trailing.length)
    throw new InvalidRecording();
  const docType = ebmlElements(bytes, header.offset, header.end).find(({ id }) => id === 0x4282);
  if (!docType || bytes.toString("ascii", docType.offset, docType.end) !== "webm")
    throw new InvalidRecording();
  const content = ebmlElements(bytes, segment.offset, segment.end);
  const tracks = content.find(({ id }) => id === 0x1654ae6b);
  if (!tracks || !content.some(({ id }) => id === 0x1f43b675) || !content.some(({ id }) => id === 0x1c53bb6b))
    throw new InvalidRecording();
  return webmTrackCodec(bytes, tracks);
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

/** The large WebM profile requires closed segment sizes and a terminal cues table. */
export function validateLargeWebm(first: Buffer, last: Buffer, total: number): RecordingCodec {
  if (first.length !== RECORDING_CHUNK_BYTES || !last.length || last.length > RECORDING_CHUNK_BYTES ||
      total <= RECORDING_PILOT_MAX_BYTES || total > MAX_CHUNKED_RECORDING_BYTES) throw new InvalidRecording();
  const headerId = vint(first, 0, first.length, true);
  const headerSize = vint(first, headerId.offset, first.length, false);
  const headerEnd = headerSize.offset + headerSize.value;
  if (headerId.value !== 0x1a45dfa3 || headerEnd >= first.length) throw new InvalidRecording();
  const documentType = ebmlElements(first, headerSize.offset, headerEnd).find(({ id }) => id === 0x4282);
  if (!documentType || first.toString("ascii", documentType.offset, documentType.end) !== "webm") throw new InvalidRecording();
  const segment = vint(first, headerEnd, first.length, true);
  const segmentSize = vint(first, segment.offset, first.length, false);
  if (segment.value !== 0x18538067 || segmentSize.offset + segmentSize.value !== total) throw new InvalidRecording();
  const cueHeader = Buffer.from([0x1c, 0x53, 0xbb, 0x6b]);
  const cues = last.lastIndexOf(cueHeader);
  if (cues === -1) throw new InvalidRecording();
  const cueSize = vint(last, cues + cueHeader.length, last.length, false);
  if (cueSize.offset + cueSize.value !== last.length || cueSize.value === 0) throw new InvalidRecording();
  let cursor = segmentSize.offset;
  for (let totalElements = 0; totalElements < 4096 && cursor < first.length; totalElements++) {
    const id = vint(first, cursor, first.length, true);
    const size = vint(first, id.offset, first.length, false);
    const end = size.offset + size.value;
    if (end > first.length) break;
    if (id.value === 0x1654ae6b) return webmTrackCodec(first, { id: id.value, offset: size.offset, end });
    cursor = end;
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
