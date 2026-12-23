// Playlist queue with repeat modes and shuffle.

export function formatDuration(totalSeconds) {
  const seconds = totalSeconds % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60);
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${ss}`;
  }
  return `${minutes}:${ss}`;
}

export function shuffle(items, random = Math.random) {
  return [...items].sort(() => random() - 0.5);
}

export class Playlist {
  constructor(tracks = []) {
    this.tracks = [...tracks];
    this.index = 0;
    this.repeat = "off";
  }

  add(track) {
    this.tracks.push(track);
  }

  remove(position) {
    if (!Number.isInteger(position) || position < 0 || position >= this.tracks.length) {
      throw new RangeError(`no track at ${position}`);
    }
    this.tracks.splice(position, 1);
    if (position < this.index) {
      this.index -= 1;
    }
    if (this.index >= this.tracks.length) {
      this.index = 0;
    }
  }

  setRepeat(mode) {
    if (!["off", "all", "one"].includes(mode)) {
      throw new Error(`unknown repeat mode ${mode}`);
    }
    this.repeat = mode;
  }

  current() {
    return this.tracks[this.index] ?? null;
  }

  next() {
    if (this.tracks.length === 0) {
      return null;
    }
    if (this.repeat === "one") {
      return this.current();
    }
    if (this.index + 1 < this.tracks.length) {
      this.index += 1;
    } else if (this.repeat === "all") {
      this.index = 0;
    } else {
      return null;
    }
    return this.current();
  }

  totalSeconds() {
    return this.tracks.reduce((sum, t) => sum + t.seconds, 0);
  }
}
