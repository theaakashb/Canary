// The bird: Canary's status light, drawn from dots. Ported from the design's
// drawing code; the dot maps are the design's and must not be redrawn.

export type Mood = "healthy" | "degraded" | "down" | "resting" | "nodata";

// Dot maps, 29 wide. Y body, W wing, B beak, L legs, K eye (left unlit).
const BIRD = ["..................YYYYY......", ".................YYYYYYY.....", "................YYYYYYYYY....", "...............YYYYYYYYYYB...", "...............YYYYYYYYYYBBB.", "..............YYYYYYYYYYYBBB.", "..............YYYYYYYYYYY....", ".............YYYYYYYYYYYY....", "............YYYYYYYYYYYYY....", "...........YYYYYYYYYYYYYY....", ".........YYYYYWWWWYYYYYYY....", "........YYYWWWWWWWYYYYYYY....", "........YYWWWWWWWWWYYYYYY....", ".......YYWWWWWWWWWWYYYYYY....", ".......YWWWWWWWWWWYYYYYYY....", "......YWWWWWWWWWWWYYYYYY.....", "......WWWWWWWWWWWYYYYYYY.....", "......WWWWWWWWWWYYYYYYY......", ".....WWWWWWWWWWYYYYYYYY......", "....WWWWWWWWYYYYYYYYYY.......", "....WWWWWYYYYYYYYYYYY........", "...WWWWWYYYYYYYYYYY..........", "...WWWWW.....YYY.............", "..WWWWWW......L...L..........", ".WWWWWW.......L...L..........", ".WWWWW........L...L..........", "WWWWW.........L...L..........", ".WWW.........................", "..W.........................."];
const PUFF = [".............................", ".............................", ".............................", "...............YYYYYY........", "..............YYYYYYYYY......", "...........YYYYYYYYYYYYY.....", "........YYYYYYYYYYYYYYYYY....", ".......YYYYYYYYYYYYYYYYYYY...", "......YYYYYYYYYYYYYYYYYYYY...", ".....YYYYYYYYYYYYYYKKKKKYB...", "....YYYYYYYYYYYYYYYYYKKYYBBB.", "...YYYYYYWWWYYYYYYYYYYYYYBBB.", "...YYYYWWWWWWYYYYYYYYYYYYY...", "...YYWWWWWWWWWYYYYYYYYYYYY...", "...YWWWWWWWWWWYYYYYYYYYYYY...", "..YYWWWWWWWWWWWYYYYYYYYYYY...", "..YWWWWWWWWWWWWYYYYYYYYYYY...", "...WWWWWWWWWWWYYYYYYYYYYYY...", "...WWWWWWWWWWWYYYYYYYYYYYY...", "..WWWWWWWWWWWWYYYYYYYYYYYY...", "..WWWWWWWWWWWYYYYYYYYYYYY....", ".WWWWWWWWWWWYYYYYYYYYYYYY....", "WWWWWWWWWWYYYYYYYYYYYYYY.....", "WWWWWWYYYYYYYYYYYYYYYYY......", "WWWWW..YYYYYYYYYYYYYYY.......", ".WWW....YYYYYYYYYYYY.........", "...........YYYYYYY...........", "............L....L...........", "............................."];
const GHOST = ["..................WWWWW......", ".................W.....W.....", "................W.......W....", "...............W.........W...", "...............W..........WW.", "..............W..........WWW.", "..............W.........W....", ".............W..........W....", "............W...........W....", "...........W............W....", ".........WW.............W....", "........W...............W....", "........W...............W....", ".......W................W....", ".......W................W....", "......W................W.....", "......W................W.....", "......W...............W......", ".....W................W......", "....W................W.......", "....W..............WW........", "...W....WWWWW...WWW..........", "...W...W.....W.W.............", "..W....W......W...W..........", ".W....W.......W...W..........", ".W...W........W...W..........", "W...W.........W...W..........", ".W.W.........................", "..W.........................."];
const EYES: Record<string, readonly (readonly [number, number])[]> = {
  healthy: [[21, 3], [22, 3], [21, 4], [22, 4]],
  blink: [[20, 4], [21, 5], [22, 5], [23, 4]],
  down: [[20, 2], [22, 2], [21, 3], [20, 4], [22, 4]],
};
// The sleeping mark of the resting bird, in the 42-wide picture: a large and a small Z.
const ZZ = [[9, 8], [10, 8], [11, 8], [12, 8], [11, 9], [10, 10], [9, 11], [10, 11], [11, 11], [12, 11], [14, 4], [15, 4], [16, 4], [15, 5], [14, 6], [15, 6], [16, 6]];
const MINI = ["......YYY..", ".....YY.YB.", ".....YYYYBB", "....YYYYY..", "..YWWYYYY..", "..WWWYYYY..", ".WWWYYYY...", "WWWYYYY....", "WW...L.L...", "W....L.L..."];
const MINIPUFF = ["...YYYYY...", "..YYYYYYY..", ".YYYYYYKY..", ".YWWYYYYYB.", "WWWWYYYYYBB", "WWWWWYYYY..", ".WWWYYYYY..", "..YYYYYYY..", "...L..L...."];
const MINIGHOST = ["......WWW..", ".....W...W.", ".....W...WW", "....W...W..", "..WW....W..", "..W.....W..", ".W.....W...", "W....WW....", "WWWWW......"];

export const BIRD_LABELS: Record<Mood, string> = {
  healthy: "Green canary singing: up",
  degraded: "Yellow canary puffed up on its perch: degraded",
  down: "Red canary fallen off its perch: down",
  resting: "Grey canary asleep on its perch: paused or in maintenance",
  nodata: "Grey outline of a canary: no data",
};

export interface Drawing {
  box: string;
  /** Radius of the disc behind a large bird; 0 for a small one. */
  disc: number;
  off: string;
  perch: string;
  body: string;
  wing: string;
  beak: string;
}

function dot(x: number, y: number, r: number): string {
  return `M${x + 0.5 - r} ${y + 0.5}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
}

const cache = new Map<string, Drawing>();

/** The bird's paths. `beat` (0 to 13) is the song: only the large healthy bird uses it. */
export function draw(mood: Mood, mini: boolean, beat = 0): Drawing {
  const key = `${mood}${mini ? "m" : ""}${mood === "healthy" && !mini ? beat : 0}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const dead = mood === "down";
  const out: Record<string, string> = { Y: "", W: "", B: "", L: "", off: "", perch: "" };
  const big: Partial<Record<Mood, string[]>> = { degraded: PUFF, resting: PUFF, nodata: GHOST };
  const small: Partial<Record<Mood, string[]>> = { degraded: MINIPUFF, resting: MINIPUFF, nodata: MINIGHOST };
  const src = (mini ? small : big)[mood] ?? (mini ? MINI : BIRD);
  const rows = src.map((r) => r.split(""));
  if (!mini) {
    for (const [x, y] of EYES[mood === "healthy" && beat === 12 ? "blink" : mood] ?? []) rows[y][x] = "K";
    if (mood === "healthy" && [2, 3, 5, 6].includes(beat)) {
      // The beak opens: the song.
      rows[2][25] = "B"; rows[2][26] = "B"; rows[2][27] = "B"; rows[3][25] = "B"; rows[3][26] = "B";
      rows[4][25] = "B"; rows[4][26] = "."; rows[4][27] = ".";
      rows[5][25] = "B"; rows[5][26] = "B"; rows[5][27] = ".";
    }
  }
  if (dead) rows.reverse();
  const r = mini ? 0.5 : 0.41;
  const dx = mini ? 0 : 6;
  const dy = mini ? 0 : dead ? 8 : 6;
  const lit = new Set<string>();
  rows.forEach((row, y) => {
    row.forEach((c, x) => {
      if (c === ".") return;
      lit.add(`${x + dx},${y + dy}`);
      if (out[c] !== undefined) out[c] += dot(x + dx, y + dy, r);
    });
  });
  if (!mini) {
    if (mood === "resting") {
      for (const [x, y] of ZZ) {
        lit.add(`${x},${y}`);
        out.W += dot(x, y, r);
      }
    }
    const py = dead ? 6 : 33;
    for (let y = 0; y < 42; y++) {
      for (let x = 0; x < 42; x++) {
        if (Math.hypot(x + 0.5 - 21, y + 0.5 - 21) >= 20 || lit.has(`${x},${y}`)) continue;
        if (y === py) out.perch += dot(x, y, r);
        else out.off += dot(x, y, 0.2);
      }
    }
  }
  const drawing: Drawing = {
    box: mini ? "-0.5 -1 12 12" : "0 0 42 42",
    disc: mini ? 0 : 21,
    off: out.off,
    perch: out.perch + out.L,
    body: out.Y,
    wing: out.W,
    beak: out.B,
  };
  cache.set(key, drawing);
  return drawing;
}

/** The bird on "Add monitor" has five places along the button's flat top. 0 is the right one, where it starts. */
export const PERCHES = 5;

/** Its way from one place to another: hops of 15px, 5px high, beak first. The last frame is where it stays. */
export function hopFrames(from: number, to: number): { transform: string; easing: string }[] {
  const way = Math.sign(to - from);
  const frame = (place: number, up: number) => ({ transform: `translate(${-15 * place}px, ${-up}px) scaleX(${-way})`, easing: up ? "ease-in" : "ease-out" });
  const frames = [frame(from, 0)];
  for (let at = from; at !== to; at += way) frames.push(frame(at + way / 2, 5), frame(at + way, 0));
  return frames;
}
