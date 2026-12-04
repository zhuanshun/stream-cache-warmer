export class SpeedWindow {
  constructor(windowMilliseconds = 5000, sampleEvery = 200) {
    this.window = windowMilliseconds; this.sampleEvery = sampleEvery; this.points = []; this.lastEvent = -Infinity;
  }
  add(total, time = Date.now()) {
    this.lastEvent = time;
    if (!this.points.length || time - this.points.at(-1).time >= this.sampleEvery) this.points.push({ time, bytes: total });
    while (this.points.length > 1 && time - this.points[0].time > this.window) this.points.shift();
  }
  rate(total, time = Date.now()) {
    if (!this.points.length || time - this.lastEvent > this.window) return 0;
    const first = this.points[0];
    return Math.max(0, total - first.bytes) / Math.max(1, (time - first.time) / 1000);
  }
}
