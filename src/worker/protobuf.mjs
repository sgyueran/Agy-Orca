// Minimal protobuf wire-format decoder for Antigravity local SQLite blobs.

export function decodeFields(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const result = new Map();
  let offset = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const keyBig = readVarint();
    const wireType = Number(keyBig & 7n);
    const fieldNumberBig = keyBig >> 3n;
    if (fieldNumberBig < 1n || fieldNumberBig > 536870911n) {
      throw new Error('Invalid protobuf field number');
    }
    const fieldNumber = Number(fieldNumberBig);

    let value;
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, readVarint()));
    } else if (wireType === 1 || wireType === 2 || wireType === 5) {
      const lengthBig = wireType === 2 ? readVarint() : wireType === 1 ? 8n : 4n;
      const length = Number(lengthBig);
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf payload');
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    let list = result.get(fieldNumber);
    if (!list) {
      list = [];
      result.set(fieldNumber, list);
    }
    list.push(value);
  }

  return result;
}

export function firstField(map, fieldNumber, fallback = null) {
  return map?.get(fieldNumber)?.[0] ?? fallback;
}

export function nestedFields(map, fieldNumber) {
  const raw = firstField(map, fieldNumber);
  if (!raw || typeof raw === 'number' || !raw.length) return new Map();
  return decodeFields(raw);
}

export function fieldString(map, fieldNumber) {
  const raw = firstField(map, fieldNumber);
  if (!raw || typeof raw === 'number') return '';
  return Buffer.from(raw).toString('utf8');
}

export function fieldTimestampMs(map, fieldNumber) {
  const raw = firstField(map, fieldNumber);
  if (!raw || typeof raw === 'number' || !raw.length) return null;
  const ts = decodeFields(raw);
  const seconds = firstField(ts, 1, 0);
  const nanos = firstField(ts, 2, 0);
  const ms = seconds * 1000 + nanos / 1e6;
  return Number.isFinite(ms) ? ms : null;
}

export function decodePackedVarints(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const values = [];
  let offset = 0;
  while (offset < data.length) {
    let value = 0n;
    let done = false;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) {
        done = true;
        break;
      }
    }
    if (!done) throw new Error('Truncated protobuf packed varint');
    values.push(Number(BigInt.asIntN(64, value)));
  }
  return values;
}

// Note: proto3 encodes zero-duration as empty bytes, which intentionally returns null here
// so callers treat unset/zero durations uniformly when computing TTFT/streaming latency.
export function fieldDurationMs(map, fieldNumber) {
  return fieldTimestampMs(map, fieldNumber);
}
