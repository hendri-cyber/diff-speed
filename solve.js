// A faster drop-in for makefun-diff 1.0.0.
//
// Same patch, byte for byte: the same line splitting, the same Myers greedy
// search with make.fun's tie-break (the deletion wins a tie, the path
// furthest into the old text, no edge diagonal pruned, every run of equal
// lines followed to its end), the same hunk building and the same patch
// text. Only the work is different:
//   - lines are interned once per case, so the search compares small
//     integers instead of strings;
//   - the search keeps the furthest x reached on each diagonal in flat
//     Int32Arrays, one row per edit depth, and rebuilds the winning path
//     from those rows instead of carrying a linked list of components.
// No dependency, no WebAssembly, no native code, nothing read from outside
// this repository. Each case is answered alone; nothing is kept from one
// case to the next.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/**
 * A text's lines, interned. Returns the line ids (one per line, equal lines
 * share an id), the line strings, and the byte offset each line starts at
 * (starts[n] is the text's length). `table` is the case's shared intern
 * table (one Map for both texts, so an old line and a new line that are
 * equal get the same id); it is created fresh per case. The key is the
 * line's part (its text before the "\n"): every line but the last has a
 * "\n", so two such lines are equal exactly when their parts are, and a
 * last line with no "\n" is keyed by its part plus one, which no part can
 * be (a part holds no "\n"). Keying by the part, not by the line string,
 * keeps the map from hashing a fresh two-piece string per line.
 */
function tokenize(text, table) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = last + (parts[last] !== '' ? 1 : 0);
  const ids = new Int32Array(n);
  const lines = new Array(n);
  const starts = new Int32Array(n + 1);
  let pos = 0;
  for (let i = 0; i < last; i++) {
    const line = parts[i] + '\n';
    lines[i] = line;
    starts[i] = pos;
    pos += parts[i].length + 1;
    let id = table.get(parts[i]);
    if (id === undefined) {
      id = table.size;
      table.set(parts[i], id);
    }
    ids[i] = id;
  }
  starts[last] = pos;
  if (parts[last] !== '') {
    const line = parts[last];
    lines[last] = line;
    const key = line + '\n';
    let id = table.get(key);
    if (id === undefined) {
      id = table.size;
      table.set(key, id);
    }
    ids[last] = id;
    pos += line.length;
  }
  starts[n] = pos;
  return { ids, lines, starts, n };
}

/**
 * The runs of the edit script of oldIds into newIds: [{ kind, count }], in
 * order. The same search the reference runs (its header's rule), only the
 * bookkeeping is flat: rows[d] is, per diagonal k = 2j - d, how many old
 * lines the furthest path at depth d consumed (rows[d][j + 1], a large
 * UNDEF_X where no path runs, the two outer slots padding so every read
 * is an in-range integer), and the winning path is rebuilt from those
 * rows.
 * X is x + 1, so a path's Y is X - k, the next old line is oldIds[X] and
 * the next new line newIds[Y]; the large UNDEF_X fails the bounds checks
 * below on its own, so no explicit "is there a path" test is needed. Only
 * the diagonal kEnd = oldLen - newLen can reach both ends, so only it is
 * tested for the finish.
 */
function editRuns(oldIds, newIds) {
  const oldLen = oldIds.length;
  const newLen = newIds.length;
  const rows = [];
  const UNDEF_X = 0x7fffffff;
  // Depth 0: the path from (0, 0) over the opening run of equal lines.
  let X = 0;
  let Y = 0;
  while (X < oldLen && Y < newLen && oldIds[X] === newIds[Y]) {
    X++;
    Y++;
  }
  const row0 = new Int32Array(3);
  row0[0] = UNDEF_X;
  row0[1] = X;
  row0[2] = UNDEF_X;
  rows.push(row0);
  if (X >= oldLen && Y >= newLen) return [];
  const kEnd = oldLen - newLen;
  const maxEdit = oldLen + newLen;
  for (let d = 1; d <= maxEdit; d++) {
    const prev = rows[d - 1];
    const cur = new Int32Array(d + 3);
    cur[0] = UNDEF_X;
    cur[d + 2] = UNDEF_X;
    rows.push(cur);
    // (kEnd + d) even: the j whose diagonal is kEnd, else no finish at d.
    const jEnd = (kEnd + d) % 2 === 0 ? (kEnd + d) / 2 : -1;
    let found = -1;
    for (let j = 0, k = -d; j <= d; j++, k += 2) {
      const Xr = prev[j];
      const Xa = prev[j + 1];
      const canRemove = Xr < oldLen;
      const canAdd = Xa - k <= newLen;
      const byDeletion = canRemove ? Xr + 1 : -1;
      const byInsertion = canAdd ? Xa : -1;
      if (byDeletion < 0 && byInsertion < 0) {
        cur[j + 1] = UNDEF_X;
        continue;
      }
      // make.fun's tie-break: the candidate further into the old text, and
      // the deletion when both reach one point.
      let xx;
      if (byDeletion >= byInsertion) xx = Xr + 1;
      else xx = Xa;
      let yy = xx - k;
      while (xx < oldLen && yy < newLen && oldIds[xx] === newIds[yy]) {
        xx++;
        yy++;
      }
      cur[j + 1] = xx;
      if (j === jEnd && xx >= oldLen) {
        found = j;
        break;
      }
    }
    if (found !== -1) return runsFromRows(rows, d, 2 * found - d, oldLen, newLen);
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/**
 * Rebuild the winning path's runs from the rows: walk back from (d, k),
 * re-deriving each step's move from the row below it with the same
 * tie-break the forward search used. Collected back to front, each step
 * contributes its run of kept lines and then its one edit, so reversing
 * and merging neighbours of one kind gives the runs in order.
 */
function runsFromRows(rows, d, kStar, oldLen, newLen) {
  const segs = [];
  let k = kStar;
  for (let d0 = d; d0 >= 1; d0--) {
    const j = (k + d0) / 2;
    const x = rows[d0][j + 1];
    const prev = rows[d0 - 1];
    const Xr = prev[j];
    const Xa = prev[j + 1];
    const canRemove = Xr < oldLen;
    const canAdd = Xa - k <= newLen;
    const byDeletion = canRemove ? Xr + 1 : -1;
    const byInsertion = canAdd ? Xa : -1;
    let xMove;
    let parentK;
    let moveKind;
    if (byDeletion >= byInsertion) {
      xMove = Xr + 1;
      parentK = k - 1;
      moveKind = DELETE;
    } else {
      xMove = Xa;
      parentK = k + 1;
      moveKind = INSERT;
    }
    const snake = x - xMove;
    if (snake > 0) segs.push({ kind: KEEP, count: snake });
    segs.push({ kind: moveKind, count: 1 });
    k = parentK;
  }
  const snake0 = rows[0][1];
  if (snake0 > 0) segs.push({ kind: KEEP, count: snake0 });
  segs.reverse();
  const runs = [];
  for (const s of segs) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === s.kind) last.count += s.count;
    else runs.push({ kind: s.kind, count: s.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const table = new Map();
  const a = tokenize(input.old, table);
  const b = tokenize(input.new, table);
  const n = a.n;
  const m = b.n;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a.ids[prefix] === b.ids[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a.ids[n - 1 - suffix] === b.ids[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.ids.subarray(prefix, n - suffix), b.ids.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a.lines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a.lines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b.lines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a.lines[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
