'use strict';

// Web only: VIDEO TO MAP - makes a map from a video of one being played (a recording of Sound Space, Rhythia or the
// map player). It tries its best, and works best with a steady view of the grid: half lock or full lock, not spin.
//
// How: the grid is marked with a box on one frame of the video. Then every frame is looked at, around the grid:
//  - the camera: in half lock it moves with the cursor, and the grid's border moves with it; it's followed by
//    finding the border in each frame (when there's no border to be seen, the camera is taken to stand still)
//  - what's not the usual picture there (compared with the frames around it, both as they stand on the screen and as
//    they move with the grid) is drawn by something that moves: notes, the cursor, hit effects
//  - square things are notes, and each note is followed from frame to frame as it comes closer
// A note coming at the grid grows: 1/size goes down steadily with time, reaching 1/(its size on the grid) when it's
// on the grid, which is the moment it's hit (the frame it vanishes in when it is). Where it is on the grid comes from
// the line it moves along: everything is seen from one point (the vanishing point, the middle of the picture), so
// position = vanishing point + (where it is on the grid - vanishing point) * (its size / its size on the grid).
window.SSQEVideoMap = (function () {
    const CELL = 44;            // analysis pixels per grid cell
    const MARGIN = 1.5;         // cells looked at around the grid on each side (the camera moves it about)
    const SIDE = Math.round(CELL * (3 + 2 * MARGIN));
    const NOTE_FILL = 0.875;    // a note's size on the grid, in cells (the games' note size 1)
    const SAMPLES = 24;         // frames for the usual picture

    class Stopped extends Error {
        constructor() {
            super('Stopped');
            this.stopped = true;
        }
    }

    // ---------------------------------------------------------------- frames

    const seek = (video, t) => new Promise(resolve => {
        if (Math.abs(video.currentTime - t) < 1e-4 && video.readyState >= 2) {
            resolve();
            return;
        }
        let done = false;
        const finish = () => {
            if (done)
                return;
            done = true;
            video.removeEventListener('seeked', finish);
            resolve();
        };
        video.addEventListener('seeked', finish);
        setTimeout(finish, 4000);
        video.currentTime = t;
    });

    // the part of the frame around the grid, at CELL pixels per cell. box: { x, y, size } in video pixels
    class Grabber {
        constructor(video, box) {
            this.video = video;
            this.canvas = document.createElement('canvas');
            this.canvas.width = this.canvas.height = SIDE;
            this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
            const cell = box.size / 3;
            this.k = CELL / cell;
            this.ox = box.x - MARGIN * cell;
            this.oy = box.y - MARGIN * cell;
            this.span = SIDE / this.k;
        }

        grab() {
            const { ctx, video, ox, oy, span, k } = this;
            const vw = video.videoWidth, vh = video.videoHeight;
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, SIDE, SIDE);
            const x0 = Math.max(0, ox), y0 = Math.max(0, oy), x1 = Math.min(vw, ox + span), y1 = Math.min(vh, oy + span);
            if (x1 > x0 && y1 > y0)
                ctx.drawImage(video, x0, y0, x1 - x0, y1 - y0, (x0 - ox) * k, (y0 - oy) * k, (x1 - x0) * k, (y1 - y0) * k);
            return frameOf(ctx.getImageData(0, 0, SIDE, SIDE).data);
        }

        // video pixels -> analysis pixels
        toLocal(x, y) {
            return [(x - this.ox) * this.k, (y - this.oy) * this.k];
        }
    }

    function frameOf(rgba) {
        const n = SIDE * SIDE;
        const rgb = new Uint8Array(n * 3), lum = new Uint8Array(n);
        for (let i = 0, j = 0; i < n; i++, j += 4) {
            const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2];
            rgb[i * 3] = r;
            rgb[i * 3 + 1] = g;
            rgb[i * 3 + 2] = b;
            lum[i] = r > g ? (r > b ? r : b) : (g > b ? g : b);
        }
        return { rgb, lum };
    }

    // ---------------------------------------------------------------- the camera (following the grid's border)

    // the border's bright pixels on the frame the box was put on
    function borderTemplate(frame) {
        const a = MARGIN * CELL, b = (MARGIN + 3) * CELL;
        const pts = [];
        const band = 3;
        for (let y = Math.floor(a - band); y <= Math.ceil(b + band); y++)
            for (let x = Math.floor(a - band); x <= Math.ceil(b + band); x++) {
                const nearX = Math.abs(x + 0.5 - a) <= band || Math.abs(x + 0.5 - b) <= band;
                const nearY = Math.abs(y + 0.5 - a) <= band || Math.abs(y + 0.5 - b) <= band;
                const inX = x + 0.5 >= a - band && x + 0.5 <= b + band, inY = y + 0.5 >= a - band && y + 0.5 <= b + band;
                if (!((nearX && inY) || (nearY && inX)))
                    continue;
                const v = frame.lum[y * SIDE + x];
                if (v >= 70)
                    pts.push(x, y, v);
            }
        // (a border all the way round: at least most of each side)
        const sides = [0, 0, 0, 0];
        for (let i = 0; i < pts.length; i += 3) {
            const x = pts[i] + 0.5, y = pts[i + 1] + 0.5;
            if (Math.abs(x - a) <= band) sides[0]++;
            if (Math.abs(x - b) <= band) sides[1]++;
            if (Math.abs(y - a) <= band) sides[2]++;
            if (Math.abs(y - b) <= band) sides[3]++;
        }
        const ok = sides.every(c => c >= CELL * 3 * 0.6);
        return ok ? new Int16Array(pts) : null;
    }

    function borderScore(tpl, lum, dx, dy) {
        let sum = 0;
        for (let i = 0; i < tpl.length; i += 3) {
            const x = tpl[i] + dx, y = tpl[i + 1] + dy;
            if (x < 0 || y < 0 || x >= SIDE || y >= SIDE)
                continue;
            const v = lum[y * SIDE + x];
            sum += v < tpl[i + 2] ? v : tpl[i + 2];
        }
        return sum;
    }

    // where the border has moved to (from the frame the box was put on): the best place within reach of the last
    function findShift(tpl, lum, near, reach, step = 1) {
        let best = -1, bx = 0, by = 0;
        const cx = Math.round(near[0]), cy = Math.round(near[1]);
        for (let dy = cy - reach; dy <= cy + reach; dy += step)
            for (let dx = cx - reach; dx <= cx + reach; dx += step) {
                const s = borderScore(tpl, lum, dx, dy);
                if (s > best) {
                    best = s;
                    bx = dx;
                    by = dy;
                }
            }
        if (step > 1)
            return findShift(tpl, lum, [bx, by], step, 1);
        // (to a fraction of a pixel, from the scores either side)
        const sub = (m, z, p) => {
            const d = m - 2 * z + p;
            return d < 0 ? Math.max(-0.5, Math.min(0.5, (m - p) / (2 * d))) : 0;
        };
        const z = best;
        const fx = sub(borderScore(tpl, lum, bx - 1, by), z, borderScore(tpl, lum, bx + 1, by));
        const fy = sub(borderScore(tpl, lum, bx, by - 1), z, borderScore(tpl, lum, bx, by + 1));
        return { shift: [bx + fx, by + fy], score: best };
    }

    // ---------------------------------------------------------------- the usual picture

    // per pixel and colour, the middle of the samples, then the lowest and highest of that around each pixel (so a
    // line that's a pixel off still counts as the usual picture)
    function usualPicture(frames, shifts) {
        const n = SIDE * SIDE, k = frames.length;
        const med = new Uint8Array(n * 3);
        const vals = new Uint8Array(k);
        for (let p = 0; p < n; p++) {
            const x = p % SIDE, y = (p - x) / SIDE;
            for (let c = 0; c < 3; c++) {
                let m = 0;
                for (let f = 0; f < k; f++) {
                    const sx = shifts ? x + shifts[f][0] : x, sy = shifts ? y + shifts[f][1] : y;
                    if (sx < 0 || sy < 0 || sx >= SIDE || sy >= SIDE)
                        continue;
                    vals[m++] = frames[f].rgb[(sy * SIDE + sx) * 3 + c];
                }
                if (!m)
                    continue;
                const v = vals.subarray(0, m).sort();
                med[p * 3 + c] = v[m >> 1];
            }
        }
        const lo = new Uint8Array(n * 3), hi = new Uint8Array(n * 3);
        for (let y = 0; y < SIDE; y++)
            for (let x = 0; x < SIDE; x++)
                for (let c = 0; c < 3; c++) {
                    let a = 255, b = 0;
                    for (let yy = Math.max(0, y - 1); yy <= Math.min(SIDE - 1, y + 1); yy++)
                        for (let xx = Math.max(0, x - 1); xx <= Math.min(SIDE - 1, x + 1); xx++) {
                            const v = med[(yy * SIDE + xx) * 3 + c];
                            if (v < a) a = v;
                            if (v > b) b = v;
                        }
                    lo[(y * SIDE + x) * 3 + c] = a;
                    hi[(y * SIDE + x) * 3 + c] = b;
                }
        return { lo, hi };
    }

    // ---------------------------------------------------------------- what moves: notes

    const mask = new Uint8Array(SIDE * SIDE);
    const label = new Int32Array(SIDE * SIDE);
    const stack = new Int32Array(SIDE * SIDE);
    const pixels = new Int32Array(SIDE * SIDE);

    function outside(rgb, i, pic, j) {
        let d = 0;
        for (let c = 0; c < 3; c++) {
            const v = rgb[i * 3 + c], a = pic.lo[j * 3 + c], b = pic.hi[j * 3 + c];
            const e = v > b ? v - b : v < a ? a - v : 0;
            if (e > d) d = e;
        }
        return d;
    }

    function sameColour(rgb, p, q) {
        const r1 = rgb[p * 3], g1 = rgb[p * 3 + 1], b1 = rgb[p * 3 + 2];
        const r2 = rgb[q * 3], g2 = rgb[q * 3 + 1], b2 = rgb[q * 3 + 2];
        const m1 = Math.max(r1, g1, b1, 1), m2 = Math.max(r2, g2, b2, 1);
        return Math.abs(r1 / m1 - r2 / m2) < 0.35 && Math.abs(g1 / m1 - g2 / m2) < 0.35 && Math.abs(b1 / m1 - b2 / m2) < 0.35;
    }

    // the notes (square things) in a frame: [{ x, y, s }] in analysis pixels (middle and size)
    function detect(frame, screenPic, gridPic, shift, threshold) {
        const { rgb } = frame;
        const sx = Math.round(shift[0]), sy = Math.round(shift[1]);
        for (let y = 0; y < SIDE; y++)
            for (let x = 0; x < SIDE; x++) {
                const i = y * SIDE + x;
                let on = outside(rgb, i, screenPic, i) > threshold;
                if (on && gridPic) {
                    const gx = x - sx, gy = y - sy;
                    if (gx >= 0 && gy >= 0 && gx < SIDE && gy < SIDE)
                        on = outside(rgb, i, gridPic, gy * SIDE + gx) > threshold;
                }
                mask[i] = on ? 1 : 0;
            }
        label.fill(0);
        const found = [];
        let next = 0;
        for (let start = 0; start < mask.length; start++) {
            if (!mask[start] || label[start])
                continue;
            next++;
            let top = 0, count = 0;
            stack[top++] = start;
            label[start] = next;
            let minx = SIDE, maxx = -1, miny = SIDE, maxy = -1;
            while (top) {
                const p = stack[--top];
                pixels[count++] = p;
                const x = p % SIDE, y = (p - x) / SIDE;
                if (x < minx) minx = x;
                if (x > maxx) maxx = x;
                if (y < miny) miny = y;
                if (y > maxy) maxy = y;
                for (let dy = -1; dy <= 1; dy++)
                    for (let dx = -1; dx <= 1; dx++) {
                        const xx = x + dx, yy = y + dy;
                        if (xx < 0 || yy < 0 || xx >= SIDE || yy >= SIDE)
                            continue;
                        const q = yy * SIDE + xx;
                        // (touching notes of different colours stay apart)
                        if (mask[q] && !label[q] && sameColour(rgb, p, q)) {
                            label[q] = next;
                            stack[top++] = q;
                        }
                    }
            }
            const w = maxx - minx + 1, h = maxy - miny + 1;
            if (count < 5 || Math.max(w, h) < 4 || Math.max(w, h) > CELL * 1.6)
                continue;
            // (notes side by side can touch: a long one is split into squares)
            const long = Math.max(w, h), short = Math.min(w, h);
            const parts = long >= short * 1.6 ? Math.min(3, Math.round(long / short)) : 1;
            for (let k = 0; k < parts; k++) {
                let x0 = minx, x1 = maxx, y0 = miny, y1 = maxy;
                if (parts > 1) {
                    const len = long / parts;
                    if (w >= h) {
                        x0 = Math.round(minx + k * len);
                        x1 = Math.round(minx + (k + 1) * len) - 1;
                    } else {
                        y0 = Math.round(miny + k * len);
                        y1 = Math.round(miny + (k + 1) * len) - 1;
                    }
                }
                const pw = x1 - x0 + 1, ph = y1 - y0 + 1;
                // a square (filled or an outline) has something along all four sides
                const band = Math.max(1, Math.round(Math.min(pw, ph) * 0.2));
                let l = 0, r = 0, t = 0, b = 0, inside = 0;
                for (let c = 0; c < count; c++) {
                    const p = pixels[c];
                    const x = p % SIDE, y = (p - x) / SIDE;
                    if (x < x0 || x > x1 || y < y0 || y > y1)
                        continue;
                    inside++;
                    if (x <= x0 + band) l++;
                    if (x >= x1 - band) r++;
                    if (y <= y0 + band) t++;
                    if (y >= y1 - band) b++;
                }
                if (inside < 4)
                    continue;
                if (Math.min(pw, ph) >= 7 && Math.min(l / ph, r / ph, t / pw, b / pw) < 0.4)
                    continue;
                found.push({ x: (x0 + x1 + 1) / 2, y: (y0 + y1 + 1) / 2, s: parts > 1 ? Math.min(pw, ph) : (pw + ph) / 2 });
            }
        }
        return found;
    }

    // ---------------------------------------------------------------- following notes from frame to frame

    // a straight line through points (weighted): [a, b] with value = a + b * t
    function fitLine(ts, vs, ws) {
        let sw = 0, st = 0, sv = 0;
        for (let i = 0; i < ts.length; i++) {
            sw += ws[i];
            st += ws[i] * ts[i];
            sv += ws[i] * vs[i];
        }
        const mt = st / sw, mv = sv / sw;
        let stt = 0, stv = 0;
        for (let i = 0; i < ts.length; i++) {
            stt += ws[i] * (ts[i] - mt) * (ts[i] - mt);
            stv += ws[i] * (ts[i] - mt) * (vs[i] - mv);
        }
        const b = stt > 0 ? stv / stt : 0;
        return [mv - b * mt, b];
    }

    class Tracker {
        constructor(vanish, p0) {
            this.v = vanish;
            this.p0 = p0;
            this.active = [];
            this.done = [];
        }

        // where a note seen at (x, y) with size s is on the grid (from the grid's middle), roughly: for matching
        place(d, shift) {
            const q = d.s / this.p0;
            const c = SIDE / 2;
            return [(d.x - this.v[0]) / q - (c + shift[0] - this.v[0]), (d.y - this.v[1]) / q - (c + shift[1] - this.v[1])];
        }

        predictSize(track, t) {
            const o = track.obs;
            const last = o[o.length - 1];
            if (o.length < 2)
                return null;
            const recent = o.slice(-6);
            const [a, b] = fitLine(recent.map(r => r.t), recent.map(r => 1 / r.s), recent.map(() => 1));
            const inv = a + b * t;
            return inv > 1e-3 ? 1 / inv : last.s * 3;
        }

        frame(t, dets, shift) {
            const pairs = [];
            const places = dets.map(d => this.place(d, shift));
            this.active.forEach((track, ti) => {
                const last = track.obs[track.obs.length - 1];
                const pred = this.predictSize(track, t);
                dets.forEach((d, di) => {
                    if (d.s < last.s * 0.8)
                        return;
                    let r;
                    if (pred) {
                        // (within a pixel and a bit, or an eighth)
                        r = d.s / pred;
                        const tol = 0.12 + 1.5 / pred;
                        if (r < 1 - tol || r > 1 + tol)
                            return;
                    } else {
                        r = d.s / (last.s * 1.15);
                        if (d.s > last.s * 2.4)
                            return;
                    }
                    const p = places[di];
                    const tol = 0.35 * CELL + 4 * this.p0 / d.s;
                    const dist = Math.hypot(p[0] - track.place[0], p[1] - track.place[1]);
                    if (dist > tol)
                        return;
                    pairs.push([dist / tol + Math.abs(Math.log(r)) / 0.2, ti, di]);
                });
            });
            pairs.sort((a, b) => a[0] - b[0]);
            const usedT = new Set(), usedD = new Set();
            for (const [, ti, di] of pairs) {
                if (usedT.has(ti) || usedD.has(di))
                    continue;
                usedT.add(ti);
                usedD.add(di);
                const track = this.active[ti];
                const d = dets[di];
                track.obs.push({ t, x: d.x, y: d.y, s: d.s, sx: shift[0], sy: shift[1] });
                // (the latest place counts most: it's from a bigger, clearer note)
                track.place = [track.place[0] * 0.4 + places[di][0] * 0.6, track.place[1] * 0.4 + places[di][1] * 0.6];
                track.missT = null;
            }
            const keep = [];
            this.active.forEach((track, ti) => {
                if (!usedT.has(ti) && track.missT === null)
                    track.missT = t;
                const lastT = track.obs[track.obs.length - 1].t;
                if (t - lastT > 0.15)
                    this.done.push(track);
                else
                    keep.push(track);
            });
            dets.forEach((d, di) => {
                if (!usedD.has(di))
                    keep.push({ obs: [{ t, x: d.x, y: d.y, s: d.s, sx: shift[0], sy: shift[1] }], place: places[di], missT: null });
            });
            this.active = keep;
        }

        finish() {
            return this.done.concat(this.active);
        }
    }

    // ---------------------------------------------------------------- tracks -> notes

    function solve(tracks, vanish, p0, opts) {
        // notes: tracks that grow steadily (the cursor and hit effects don't)
        const good = [];
        for (const tr of tracks) {
            const o = tr.obs;
            if (o.length < 3)
                continue;
            let smin = Infinity, smax = 0;
            for (const r of o) {
                smin = Math.min(smin, r.s);
                smax = Math.max(smax, r.s);
            }
            if (smax < smin * 1.25 || smax < p0 * 0.35)
                continue;
            // (how well it follows a straight line, leaving out a few frames that don't: a note it overlapped)
            let inl = o, a = 0, b = 0;
            for (let it = 0; it < 3; it++) {
                [a, b] = fitLine(inl.map(r => r.t), inl.map(r => 1 / r.s), inl.map(r => r.s ** 3));
                const res = inl.map(r => Math.abs(1 / r.s - (a + b * r.t)));
                // (sizes are whole pixels or so: a pixel either way is never too far off)
                const lim = res.slice().sort((x, y) => x - y)[res.length >> 1] * 3;
                const next = inl.filter((r, i) => res[i] <= Math.max(lim, 1 / (r.s * r.s)));
                if (next.length === inl.length || next.length < 3)
                    break;
                inl = next;
            }
            if (!(b < 0))
                continue;
            let res = 0, tot = 0;
            const mean = inl.reduce((x, r) => x + 1 / r.s, 0) / inl.length;
            for (const r of inl) {
                res += (1 / r.s - (a + b * r.t)) ** 2;
                tot += (1 / r.s - mean) ** 2;
            }
            if (inl.length < Math.max(3, o.length * 0.6) || (tot > 0 && res / tot > 0.25))
                continue;
            good.push({ tr, o, a, b, smax, last: tr.obs[tr.obs.length - 1] });
        }

        // a note's size on the grid: from the notes that vanished (were hit) as they got there
        let P = p0;
        const sizes = [];
        for (const g of good) {
            const { last } = g;
            if (g.tr.missT === null || last.s < p0 * 0.55 || last.s > p0 * 1.3)
                continue;
            const inv = g.a + g.b * (last.t + g.tr.missT) / 2;
            if (inv > 0)
                sizes.push(1 / inv);
        }
        if (sizes.length >= 6) {
            sizes.sort((x, y) => x - y);
            P = Math.max(p0 * 0.55, Math.min(p0 * 1.4, sizes[sizes.length >> 1]));
        }

        // the vanishing point: the one that puts each note at one place on the grid as it comes closer
        const C = SIDE / 2;
        const vanishFrom = (list, axis) => {
            let num = 0, den = 0;
            for (const g of list) {
                const o = g.o;
                let swb = 0, swby = 0, swba = 0;
                const rows = o.map(r => {
                    const q = r.s / P;
                    const w = r.s * r.s;
                    const gc = C + (axis ? r.sy : r.sx);
                    const y = (axis ? r.y : r.x) - gc * q;
                    swb += w * q * q;
                    swby += w * q * y;
                    swba += w * q * (1 - q);
                    return { q, w, y };
                });
                const Y = swby / swb, A = swba / swb;
                for (const r of rows) {
                    const u = (1 - r.q) - r.q * A, z = r.y - r.q * Y;
                    num += r.w * u * z;
                    den += r.w * u * u;
                }
            }
            return den > 0 ? num / den : null;
        };
        let v = vanish.slice();
        if (good.length >= 4) {
            const vx = vanishFrom(good, 0), vy = vanishFrom(good, 1);
            if (vx !== null && vy !== null && Math.hypot(vx - vanish[0], vy - vanish[1]) < CELL * 2)
                v = [vx, vy];
        }

        // each note's place and moment (followed until it was (nearly) on the grid: a note lost on the way is
        // usually found again closer, and the closer part says best where and when it is)
        const notes = [];
        for (const g of good) {
            const o = g.o;
            // (or lost on the way, but followed long enough to say where it was going)
            if (g.smax < P * (o.length >= 10 ? 0.5 : 0.7))
                continue;
            // where it is: where each frame puts it on the grid, the bigger (closer) the more it counts; frames that
            // put it somewhere else (another note picked up for a moment) are left out
            const placeOf = r => {
                const q = r.s / P;
                return [(r.x - v[0] * (1 - q)) / q - (C + r.sx), (r.y - v[1] * (1 - q)) / q - (C + r.sy)];
            };
            const places = new Map(o.map(r => [r, placeOf(r)]));
            const centre = list => {
                let sw = 0, x = 0, y = 0;
                for (const r of list) {
                    const w = r.s ** 4, p = places.get(r);
                    x += w * p[0];
                    y += w * p[1];
                    sw += w;
                }
                return [x / sw, y / sw];
            };
            let use = o, [gx, gy] = centre(o);
            for (let it = 0; it < 3; it++) {
                const keep = o.filter(r => {
                    const p = places.get(r);
                    return Math.hypot(p[0] - gx, p[1] - gy) <= 0.2 * CELL + 3 * P / r.s;
                });
                if (keep.length < 3)
                    break;
                use = keep;
                [gx, gy] = centre(use);
            }
            // when: from how fast it grows (1/size falls in a straight line, reaching 1/P on the grid)
            let [a, b] = fitLine(use.map(r => r.t), use.map(r => 1 / r.s), use.map(r => r.s ** 3));
            const resid = use.map(r => Math.abs(1 / r.s - (a + b * r.t)));
            const spread = resid.slice().sort((x, y) => x - y)[resid.length >> 1] * 3;
            const steady = use.filter((r, i) => resid[i] <= Math.max(spread, 1 / (r.s * r.s)));
            if (steady.length >= 3 && steady.length < use.length)
                [a, b] = fitLine(steady.map(r => r.t), steady.map(r => 1 / r.s), steady.map(r => r.s ** 3));
            if (!(b < 0))
                continue;
            let t = (1 / P - a) / b;
            const last = g.tr.obs[g.tr.obs.length - 1], gap = g.tr.missT;
            // hit: it vanished between the last frame it was in and the next
            if (gap !== null && last.s > P * 0.6 && use[use.length - 1] === last) {
                const frame = Math.max(gap - last.t, 1 / 120);
                if (t > last.t - 1.5 * frame && t < gap + 1.5 * frame)
                    t = Math.max(last.t, Math.min(gap, t));
            }
            if (t < o[0].t - 0.05 || t > last.t + 1.5)
                continue;
            const cx = gx / CELL, cy = gy / CELL;
            if (Math.abs(cx) > 2.2 || Math.abs(cy) > 2.2)
                continue;
            notes.push({ x: 1 - cx, y: 1 - cy, t, weight: 2 * Math.min(1.1, g.smax / P) + use.length / 100 });
        }
        notes.sort((p, q) => p.t - q.t);

        // the same note followed twice (lost for a while): kept once, as seen closest to the grid
        const merged = [];
        for (const n of notes) {
            const twin = merged.find(m => Math.abs(m.t - n.t) < 0.09 && Math.hypot(m.x - n.x, m.y - n.y) < 0.45);
            if (twin) {
                if (n.weight > twin.weight)
                    Object.assign(twin, n);
            } else
                merged.push(Object.assign({}, n));
        }

        // the box is never put exactly on the grid: lined up with the grid's cells when most notes sit on them
        const align = axis => {
            let a = 1, b = 0;
            const vals = merged.map(n => n[axis]);
            if (vals.length < 8)
                return v => v;
            for (let it = 0; it < 4; it++) {
                const near = vals.map(x => Math.max(0, Math.min(2, Math.round(a * x + b))));
                const close = vals.map((x, i) => [x, near[i]]).filter(([x, k]) => Math.abs(a * x + b - k) < 0.3);
                if (close.length < vals.length * 0.6 || new Set(close.map(c => c[1])).size < 2)
                    return v => v;
                const [ib, ia] = fitLine(close.map(c => c[0]), close.map(c => c[1]), close.map(() => 1));
                a = ia;
                b = ib;
            }
            if (a < 0.8 || a > 1.25 || Math.abs(b) > 0.45)
                return v => v;
            return v => a * v + b;
        };
        const ax = align('x'), ay = align('y');
        const out = merged.map(n => {
            let x = ax(n.x), y = ay(n.y);
            if (opts.snap) {
                x = Math.max(0, Math.min(2, Math.round(x)));
                y = Math.max(0, Math.min(2, Math.round(y)));
            } else {
                const tidy = z => Math.abs(z - Math.round(z)) < 0.08 ? Math.round(z) : Math.round(z * 100) / 100;
                x = Math.max(-0.85, Math.min(2.85, tidy(x)));
                y = Math.max(-0.85, Math.min(2.85, tidy(y)));
            }
            return { x, y, t: n.t };
        });
        // (two notes on one cell at once, after snapping: one)
        const final = [];
        for (const n of out)
            if (!final.some(m => Math.abs(m.t - n.t) < 0.02 && m.x === n.x && m.y === n.y))
                final.push(n);
        return { notes: final, info: { tracks: tracks.length, notesSeen: good.length, noteSize: P / CELL, vanish: v } };
    }

    // ---------------------------------------------------------------- the whole thing

    // opts: { video, box: { x, y, size, t } (the grid's border, on the frame at time t), from, to (seconds),
    // sensitivity (0-100), snap, progress(fraction, text), stopped() }
    async function analyze(opts) {
        const { video, box } = opts;
        const from = Math.max(0, opts.from), to = Math.min(video.duration, opts.to);
        const progress = opts.progress || (() => { });
        const check = () => {
            if (opts.stopped && opts.stopped())
                throw new Stopped();
        };
        const threshold = 95 - 0.8 * Math.max(0, Math.min(100, opts.sensitivity ?? 50));
        const grabber = new Grabber(video, box);
        const wasMuted = video.muted, wasRate = video.playbackRate;
        video.muted = true;
        video.pause();
        try {
            // the grid's border (when it can be seen) on the frame the box was put on
            progress(0, 'LOOKING AT THE GRID');
            await seek(video, box.t ?? from);
            const ref = grabber.grab();
            const tpl = borderTemplate(ref);
            const refScore = tpl ? borderScore(tpl, ref.lum, 0, 0) : 0;
            const shiftOf = (frame, near, reach) => {
                if (!tpl)
                    return [0, 0];
                const r = findShift(tpl, frame.lum, near, reach, reach > 12 ? 2 : 1);
                return r.score > refScore * 0.45 ? r.shift : null;
            };

            // the usual picture, from frames all through
            const samples = [], shifts = [];
            for (let i = 0; i < SAMPLES; i++) {
                check();
                await seek(video, from + (to - from) * (i + 0.5) / SAMPLES);
                const f = grabber.grab();
                const sh = shiftOf(f, [0, 0], Math.round(CELL * 1.2));
                samples.push(f);
                shifts.push(sh ? sh.map(Math.round) : [0, 0]);
                progress(0.02 + 0.06 * i / SAMPLES, 'LOOKING AT THE GRID');
            }
            const screenPic = usualPicture(samples, null);
            const gridPic = tpl ? usualPicture(samples, shifts) : null;
            check();

            const [vx, vy] = grabber.toLocal(video.videoWidth / 2, video.videoHeight / 2);
            const p0 = NOTE_FILL * CELL;
            const tracker = new Tracker([vx, vy], p0);
            let shift = [0, 0], lost = 0, frames = 0;
            const onFrame = t => {
                const f = grabber.grab();
                if (tpl) {
                    const sh = shiftOf(f, shift, lost > 3 ? Math.round(CELL * 1.2) : 10);
                    if (sh) {
                        shift = sh;
                        lost = 0;
                    } else
                        lost++;
                }
                const dets = detect(f, screenPic, gridPic, shift, threshold);
                tracker.frame(t, dets, shift);
                frames++;
                // (what it's seeing, in video pixels)
                if (opts.onFrame)
                    opts.onFrame(t, dets.map(d => ({ x: grabber.ox + d.x / grabber.k, y: grabber.oy + d.y / grabber.k, s: d.s / grabber.k })),
                        [shift[0] / grabber.k, shift[1] / grabber.k]);
                progress(0.08 + 0.9 * (t - from) / Math.max(1e-3, to - from), 'FINDING NOTES');
            };
            await eachFrame(video, from, to, onFrame, check, opts.step);
            progress(0.99, 'MAKING THE MAP');
            const all = tracker.finish();
            const result = solve(all, [vx, vy], p0, opts);
            if (opts.debug)
                result.info.debugTracks = all.filter(tr => tr.obs.length >= 3).map(tr => ({ missT: tr.missT, obs: tr.obs }));
            result.info.p0 = p0;
            result.info.v0 = [vx, vy];
            result.info.frames = frames;
            result.info.cameraFollowed = !!tpl;
            return result;
        } finally {
            video.pause();
            video.muted = wasMuted;
            video.playbackRate = wasRate;
        }
    }

    // every frame from..to: played (2x) and caught as each is shown where the browser can, else stepped through
    async function eachFrame(video, from, to, onFrame, check, forceStep) {
        await seek(video, from);
        if (!forceStep && typeof video.requestVideoFrameCallback === 'function') {
            await new Promise((resolve, reject) => {
                let last = -1, finished = false;
                // (as fast as it can go while still seeing (nearly) every frame: the shortest gap between frames is
                // the video's own; played slower while frames are being skipped, faster while none are)
                let rate = 2, shortest = Infinity, gaps = [];
                const pace = gap => {
                    shortest = Math.min(shortest, gap);
                    gaps.push(gap);
                    if (gaps.length < 30)
                        return;
                    const median = gaps.sort((a, b) => a - b)[gaps.length >> 1];
                    gaps = [];
                    const skipping = median > shortest * 1.6 && shortest < 1 / 45;
                    const next = skipping ? Math.max(1, rate - 0.5) : median < shortest * 1.2 ? Math.min(2, rate + 0.5) : rate;
                    if (next !== rate) {
                        rate = next;
                        video.playbackRate = rate;
                    }
                };
                const end = err => {
                    if (finished)
                        return;
                    finished = true;
                    video.pause();
                    clearInterval(watch);
                    err ? reject(err) : resolve();
                };
                const step = (now, meta) => {
                    if (finished)
                        return;
                    try {
                        check();
                        const t = meta.mediaTime;
                        if (t > to + 1e-3) {
                            end();
                            return;
                        }
                        if (t > last) {
                            if (last >= 0)
                                pace(t - last);
                            last = t;
                            onFrame(t);
                        }
                    } catch (e) {
                        end(e);
                        return;
                    }
                    video.requestVideoFrameCallback(step);
                };
                // (stopping, or the end of the video, while no new frame comes)
                const watch = setInterval(() => {
                    try {
                        check();
                    } catch (e) {
                        end(e);
                    }
                    if (video.ended || video.currentTime >= to)
                        setTimeout(() => end(), 300);
                }, 200);
                video.requestVideoFrameCallback(step);
                video.playbackRate = rate;
                video.play().catch(e => end(e));
            });
            return;
        }
        // (each step's middle: a frame is shown from its own time until the next's, so seeking right onto a frame's
        // time can land on the one before)
        const STEP = forceStep || 1 / 30;
        for (let k = 0; from + (k + 0.5) * STEP <= to; k++) {
            check();
            const t = from + (k + 0.5) * STEP;
            await seek(video, t);
            onFrame(t);
        }
    }

    // ---------------------------------------------------------------- finding the grid on a frame

    // the brightest square outline around the middle of the frame: { x, y, size } in video pixels, or null
    function findGrid(video) {
        const vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh)
            return null;
        const H = 240, W = Math.round(vw / vh * H);
        const c = document.createElement('canvas');
        c.width = W;
        c.height = H;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, W, H);
        const d = ctx.getImageData(0, 0, W, H).data;
        const lum = new Float32Array(W * H);
        for (let i = 0; i < W * H; i++)
            lum[i] = Math.max(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
        // (a pixel or so either side counts: the border is thin)
        const at = (x, y) => {
            const xi = Math.round(x), yi = Math.round(y);
            if (xi < 1 || yi < 1 || xi >= W - 1 || yi >= H - 1)
                return 0;
            const i = yi * W + xi;
            return Math.max(lum[i], lum[i - 1], lum[i + 1], lum[i - W], lum[i + W]);
        };
        const ring = (x, y, s, n) => {
            let sum = 0, low = Infinity;
            for (let side = 0; side < 4; side++) {
                let part = 0;
                for (let k = 0; k < n; k++) {
                    const f = (k + 0.5) / n;
                    const v = side === 0 ? at(x + f * s, y) : side === 1 ? at(x + f * s, y + s) : side === 2 ? at(x, y + f * s) : at(x + s, y + f * s);
                    part += v;
                }
                sum += part;
                low = Math.min(low, part / n);
            }
            return { mean: sum / (4 * n), low };
        };
        const score = (x, y, s) => {
            const on = ring(x, y, s, 24);
            const inner = ring(x + 3, y + 3, s - 6, 16).mean, outer = ring(x - 3, y - 3, s + 6, 16).mean;
            // (all four sides, brighter than just inside and outside)
            return Math.min(on.low, on.mean) - Math.max(inner, outer);
        };
        let best = { v: -Infinity };
        for (let s = Math.round(H * 0.3); s <= Math.round(H * 0.95); s += 2)
            for (let y = Math.max(2, Math.round(H * 0.5 - s * 0.85)); y + s <= H - 2 && y <= H * 0.5 - s * 0.15; y += 2)
                for (let x = Math.max(2, Math.round(W * 0.5 - s * 0.9)); x + s <= W - 2 && x <= W * 0.5 - s * 0.1; x += 2) {
                    const v = score(x, y, s);
                    if (v > best.v)
                        best = { v, x, y, s };
                }
        if (!(best.v > 30))
            return null;
        for (let it = 0; it < 2; it++)
            for (let s = best.s - 2; s <= best.s + 2; s += 0.5)
                for (let y = best.y - 2; y <= best.y + 2; y += 0.5)
                    for (let x = best.x - 2; x <= best.x + 2; x += 0.5) {
                        const v = score(x, y, s);
                        if (v > best.v)
                            best = { v, x, y, s };
                    }
        const k = vh / H;
        return { x: best.x * k, y: best.y * k, size: best.s * k };
    }

    // ---------------------------------------------------------------- the window

    const clock = s => {
        if (!Number.isFinite(s))
            return '-';
        const m = Math.floor(s / 60);
        return `${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
    };

    // the length of a video whose file doesn't say (some recordings): found by going to the end
    async function knowDuration(video) {
        if (Number.isFinite(video.duration))
            return;
        await new Promise(resolve => {
            const done = () => {
                if (Number.isFinite(video.duration)) {
                    video.removeEventListener('durationchange', done);
                    resolve();
                }
            };
            video.addEventListener('durationchange', done);
            video.currentTime = 1e7;
            setTimeout(resolve, 5000);
        });
        await seek(video, 0);
    }

    // VIDEO TO MAP: the video's window. app: the editor app; file: the video
    async function open(app, file) {
        const el = SSQE.el;
        const url = URL.createObjectURL(file);
        const video = el('video', { playsinline: '', preload: 'auto', style: { position: 'absolute', left: '0', top: '0', width: '2px', height: '2px', opacity: '0', pointerEvents: 'none' } });
        video.muted = true;
        video.src = url;
        try {
            await new Promise((resolve, reject) => {
                video.onloadedmetadata = resolve;
                video.onerror = () => reject(new Error('This video can\'t be played by your browser. Try an .mp4 (H.264) or .webm video.'));
            });
            await knowDuration(video);
            if (!video.videoWidth)
                throw new Error('This file has no picture.');
        } catch (e) {
            URL.revokeObjectURL(url);
            app.dialogs.message(e.message, 'Error');
            return;
        }
        const duration = video.duration;

        const PW = 736, PH = 414;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const view = el('canvas', { width: Math.round(PW * dpr), height: Math.round(PH * dpr), style: { left: '12px', top: '12px', width: PW + 'px', height: PH + 'px', background: '#000', cursor: 'crosshair', touchAction: 'none' } });
        const g = view.getContext('2d');
        const fit = () => {
            const k = Math.min(PW / video.videoWidth, PH / video.videoHeight);
            return { k, x: (PW - video.videoWidth * k) / 2, y: (PH - video.videoHeight * k) / 2 };
        };
        const pos = (x, y, w, h) => ({ left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
        const button = (text, x, y, w, h, onclick) => el('button', { class: 'av-button', type: 'button', style: pos(x, y, w, h), onclick }, text);
        const text = (t, x, y, w, h, extra = {}) => el('div', { class: 'av-label', style: { ...pos(x, y, w, h), ...extra } }, t);

        // the grid's border: a guess until it's found or put there
        let box = { x: video.videoWidth / 2 - video.videoHeight * 0.3, y: video.videoHeight * 0.2, size: video.videoHeight * 0.6 };
        let boxT = 0;
        let from = 0, to = duration;
        let running = false, stop = false, seen = null;

        const draw = () => {
            const f = fit();
            g.setTransform(dpr, 0, 0, dpr, 0, 0);
            g.fillStyle = '#000';
            g.fillRect(0, 0, PW, PH);
            if (video.readyState >= 2)
                g.drawImage(video, f.x, f.y, video.videoWidth * f.k, video.videoHeight * f.k);
            const shift = seen ? seen.shift : [0, 0];
            const bx = f.x + (box.x + shift[0]) * f.k, by = f.y + (box.y + shift[1]) * f.k, bs = box.size * f.k;
            // (outside the grid dimmed while it's being put in place)
            if (!running) {
                g.fillStyle = 'rgba(0,0,0,0.35)';
                g.beginPath();
                g.rect(0, 0, PW, PH);
                g.rect(bx, by, bs, bs);
                g.fill('evenodd');
            }
            g.strokeStyle = '#ffd400';
            g.lineWidth = 2;
            g.strokeRect(bx, by, bs, bs);
            g.lineWidth = 1;
            g.strokeStyle = 'rgba(255,212,0,0.55)';
            g.beginPath();
            for (let i = 1; i < 3; i++) {
                g.moveTo(bx + bs * i / 3, by);
                g.lineTo(bx + bs * i / 3, by + bs);
                g.moveTo(bx, by + bs * i / 3);
                g.lineTo(bx + bs, by + bs * i / 3);
            }
            g.stroke();
            if (!running) {
                g.fillStyle = '#ffd400';
                for (const [cx, cy] of [[bx, by], [bx + bs, by], [bx, by + bs], [bx + bs, by + bs]])
                    g.fillRect(cx - 5, cy - 5, 10, 10);
            }
            // (while it works: the notes it sees)
            if (running && seen) {
                g.strokeStyle = '#ff3b3b';
                g.lineWidth = 2;
                for (const d of seen.dets)
                    g.strokeRect(f.x + (d.x - d.s / 2) * f.k, f.y + (d.y - d.s / 2) * f.k, d.s * f.k, d.s * f.k);
            }
        };

        // dragging the box: inside moves it, a corner resizes it (it stays square), outside draws a new one
        let drag = null;
        const toVideo = e => {
            const r = view.getBoundingClientRect(), f = fit();
            const sx = PW / r.width, sy = PH / r.height;
            return [((e.clientX - r.left) * sx - f.x) / f.k, ((e.clientY - r.top) * sy - f.y) / f.k, f.k * r.width / PW];
        };
        view.addEventListener('pointerdown', e => {
            if (running)
                return;
            const [x, y, k] = toVideo(e);
            const grab = 9 / k;
            const corners = [[box.x, box.y], [box.x + box.size, box.y], [box.x, box.y + box.size], [box.x + box.size, box.y + box.size]];
            const ci = corners.findIndex(([cx, cy]) => Math.abs(x - cx) <= grab && Math.abs(y - cy) <= grab);
            if (ci >= 0)
                drag = { mode: 'size', anchor: corners[3 - ci] };
            else if (x >= box.x && x <= box.x + box.size && y >= box.y && y <= box.y + box.size)
                drag = { mode: 'move', dx: x - box.x, dy: y - box.y };
            else
                drag = { mode: 'size', anchor: [x, y] };
            boxT = video.currentTime;
            view.setPointerCapture(e.pointerId);
        });
        view.addEventListener('pointermove', e => {
            if (!drag)
                return;
            const [x, y] = toVideo(e);
            if (drag.mode === 'move') {
                box = { ...box, x: x - drag.dx, y: y - drag.dy };
            } else {
                const [ax, ay] = drag.anchor;
                const size = Math.max(12, Math.max(Math.abs(x - ax), Math.abs(y - ay)));
                box = { x: x < ax ? ax - size : ax, y: y < ay ? ay - size : ay, size };
            }
            draw();
        });
        const endDrag = () => drag = null;
        view.addEventListener('pointerup', endDrag);
        view.addEventListener('pointercancel', endDrag);

        const timeLabel = text('', 470, 458, 278, 20, { justifyContent: 'flex-end' });
        const scrub = el('input', { type: 'range', min: '0', max: String(duration), step: '0.01', style: { ...pos(12, 432, 736, 22), margin: '0' } });
        scrub.value = '0';
        const showTime = () => timeLabel.textContent = `${clock(video.currentTime)} / ${clock(duration)}`;
        scrub.addEventListener('input', () => {
            if (!running)
                video.currentTime = +scrub.value;
        });
        video.addEventListener('seeked', () => {
            draw();
            showTime();
        });
        const rangeLabel = text('', 12, 458, 450, 20);
        const showRange = () => rangeLabel.textContent = `Make the map from ${clock(from)} to ${clock(to)} of the video`;
        const findGridHere = () => {
            const found = findGrid(video);
            if (found) {
                box = found;
                boxT = video.currentTime;
                status.textContent = 'Found the grid - check the box is on its border.';
            } else
                status.textContent = 'Couldn\'t find the grid here - put the box on it yourself (or go to a moment it can be seen).';
            draw();
        };
        const setStart = () => {
            from = Math.min(video.currentTime, to - 1);
            showRange();
        };
        const setEnd = () => {
            to = Math.max(video.currentTime, from + 1);
            showRange();
        };

        const snap = el('input', { type: 'checkbox' });
        snap.checked = app.settings.videoMapSnap !== false;
        const snapLabel = el('label', { class: 'av-check', style: pos(12, 520, 360, 22) }, snap, el('span', { class: 'av-check-box' }), el('span', {}, 'Snap notes to the grid (off for quantum maps)'));
        const sens = el('input', { type: 'range', min: '0', max: '100', step: '1', style: { ...pos(520, 521, 228, 20), margin: '0' } });
        sens.value = String(app.settings.videoMapSensitivity ?? 50);
        const save = () => {
            app.settings.videoMapSnap = snap.checked;
            app.settings.videoMapSensitivity = +sens.value;
            SSQE.Settings.save(app.settings);
        };
        snap.addEventListener('change', save);
        sens.addEventListener('change', save);

        const help = text('1. Go to a moment where the grid can be seen, and put the yellow box on its border: FIND GRID tries to, or\n' +
            '    drag inside the box to move it, a corner to size it, or draw a new one.\n' +
            '2. SET START where the song starts (the map starts there) and SET END where it ends.\n' +
            '3. MAKE MAP. Works best with the camera on half lock or full lock (not spin) and the grid\'s border showing.\n' +
            'It does its best, but check the map: it can miss notes (or see some that aren\'t there).', 12, 552, 736, 70,
            { alignItems: 'flex-start', whiteSpace: 'pre-wrap', fontSize: '11.5px', lineHeight: '14px' });
        const status = text('', 12, 626, 560, 22, { fontWeight: 'bold' });
        const makeButton = button('MAKE MAP', 580, 622, 168, 30, () => running ? (stop = true) : make());

        const controls = [
            view, video, scrub, rangeLabel, timeLabel,
            button('FIND GRID', 12, 484, 110, 26, findGridHere),
            button('SET START', 132, 484, 110, 26, setStart),
            button('SET END', 252, 484, 110, 26, setEnd),
            button('WHOLE VIDEO', 372, 484, 110, 26, () => {
                from = 0;
                to = duration;
                showRange();
            }),
            snapLabel,
            text('Sensitivity:', 420, 521, 96, 20, { justifyContent: 'flex-end' }),
            sens, help, status, makeButton,
        ];
        const win = app.dialogs.floating('video_to_map', `Video to Map - ${file.name}`, 760, 662, controls, () => {
            stop = true;
            video.pause();
            setTimeout(() => {
                video.removeAttribute('src');
                video.load();
                URL.revokeObjectURL(url);
            }, 100);
        });

        // the song's map, from the video: notes, then the sound as an MP3, then into the editor
        const make = async () => {
            running = true;
            stop = false;
            makeButton.textContent = 'STOP';
            scrub.disabled = true;
            let lastDraw = 0;
            try {
                const result = await analyze({
                    video, box: { ...box, t: boxT }, from, to, sensitivity: +sens.value, snap: snap.checked,
                    stopped: () => stop,
                    progress: (f, what) => status.textContent = `${what}... ${Math.floor(f * 100)}%`,
                    onFrame: (t, dets, shift) => {
                        seen = { dets, shift };
                        const now = performance.now();
                        if (now - lastDraw > 60) {
                            lastDraw = now;
                            draw();
                            scrub.value = String(t);
                            showTime();
                        }
                    },
                });
                seen = null;
                if (!result.notes.length) {
                    status.textContent = '';
                    app.dialogs.message('No notes were found. Check the box is on the grid\'s border (at the moment it was put there), and that the start and end are right, or try a higher sensitivity.', 'Warning');
                    return;
                }
                status.textContent = 'READING THE SONG...';
                const song = await songOf(app, file, from, to, pct => status.textContent = `CONVERTING THE SONG TO MP3... ${pct}%`, () => stop);
                const name = file.name.replace(/\.[^.]*$/, '');
                const id = SSQE.Formats.fixId(name) || 'video';
                await app.storage.putAudio(id, song.blob);
                const map = new SSQE.Map();
                map.soundId = id;
                map.props.songName = name;
                map.notes.items.push(...result.notes.map(n => new SSQE.Note(n.x, n.y, Math.max(0, Math.round((n.t - from) * 1000)))));
                map.notes.sort();
                window.SSQEStats && SSQEStats.add('mapsCreated');
                win.close();
                await app.openNewMap(map, null);
                const editor = app.editor;
                if (editor) {
                    editor.toast(`MADE ${result.notes.length} NOTES FROM THE VIDEO`, 'other', 6);
                    if (!song.fromVideo)
                        app.dialogs.message('The video\'s sound couldn\'t be read, so the map has a silent song for now: use Change Audio (in the editor\'s options) to give it the song.', 'Warning');
                    // (straight on to exporting it as an .sspm)
                    app.dialogs.exportSspm(editor);
                }
            } catch (e) {
                seen = null;
                if (e && e.stopped)
                    status.textContent = 'Stopped.';
                else {
                    console.warn(e);
                    status.textContent = '';
                    app.dialogs.message(`Making the map failed: ${e.message}`, 'Error');
                }
            } finally {
                running = false;
                makeButton.textContent = 'MAKE MAP';
                scrub.disabled = false;
                draw();
            }
        };

        showRange();
        showTime();
        // (a third of the way in is usually during the map: the grid is looked for there)
        await seek(video, Math.min(duration * 0.33, duration));
        scrub.value = String(video.currentTime);
        findGridHere();
        if (!/^Found/.test(status.textContent))
            status.textContent = 'Put the yellow box on the grid\'s border.';
        draw();
        showTime();
    }

    // the video's sound from..to as an MP3 (or silence the length of it, when it can't be read): { blob, fromVideo }
    async function songOf(app, file, from, to, progress, stopped) {
        let buffer = null;
        try {
            const ctx = new OfflineAudioContext(1, 1, 44100);
            buffer = await ctx.decodeAudioData(await file.arrayBuffer());
        } catch (e) {
            console.warn('The video\'s sound could not be read', e);
        }
        if (stopped())
            throw new Stopped();
        const rate = buffer ? buffer.sampleRate : 44100, channels = buffer ? Math.min(2, buffer.numberOfChannels) : 1;
        const start = Math.floor(from * rate), end = Math.max(start + 1, Math.min(buffer ? buffer.length : Infinity, Math.ceil(to * rate)));
        const part = new AudioBuffer({ length: end - start, numberOfChannels: channels, sampleRate: rate });
        if (buffer)
            for (let c = 0; c < channels; c++)
                part.copyToChannel(buffer.getChannelData(c).subarray(start, end), c);
        const blob = await app.encodeMp3(part, progress);
        return { blob, fromVideo: !!buffer };
    }

    return { open, analyze, findGrid, solve, Stopped, CELL };
})();
