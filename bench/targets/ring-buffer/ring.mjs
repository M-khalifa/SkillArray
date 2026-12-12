// Fixed-capacity ring buffer and a moving average built on it.

export class RingBuffer {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.items = new Array(capacity);
    this.start = 0;
    this.length = 0;
  }

  push(value) {
    if (this.length < this.capacity) {
      this.items[(this.start + this.length) % this.capacity] = value;
      this.length += 1;
      return undefined;
    }
    const evicted = this.items[this.start];
    this.items[this.start] = value;
    this.start = (this.start + 1) % this.capacity;
    return evicted;
  }

  shift() {
    if (this.length === 0) {
      return undefined;
    }
    const value = this.items[this.start];
    this.items[this.start] = undefined;
    this.start = (this.start + 1) % this.capacity;
    this.length -= 1;
    return value;
  }

  at(index) {
    if (!Number.isInteger(index) || index < -this.length || index >= this.length) {
      return undefined;
    }
    const offset = index < 0 ? index + this.length : index;
    return this.items[(this.start + offset) % this.capacity];
  }

  toArray() {
    const out = [];
    for (let i = 0; i < this.length; i += 1) {
      out.push(this.items[(this.start + i) % this.capacity]);
    }
    return out;
  }

  clear() {
    this.items = new Array(this.capacity);
    this.start = 0;
    this.length = 0;
  }

  get isFull() {
    return this.length === this.capacity;
  }
}

export class MovingAverage {
  constructor(window) {
    this.buffer = new RingBuffer(window);
  }

  add(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("value must be a finite number");
    }
    this.buffer.push(value);
    return this.average();
  }

  average() {
    if (this.buffer.length === 0) {
      return null;
    }
    const values = this.buffer.toArray();
    const sum = values.reduce((acc, v) => acc + v, 0);
    if (Number.isFinite(sum)) {
      return sum / values.length;
    }
    let scale = 1;
    while (scale < values.length) {
      scale *= 2;
    }
    const scaled = values.reduce((acc, v) => acc + v / scale, 0);
    return (scaled / values.length) * scale;
  }

  range() {
    if (this.buffer.length === 0) {
      return null;
    }
    const values = this.buffer.toArray();
    let min = values[0];
    let max = values[0];
    for (const v of values) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { min, max };
  }
}
