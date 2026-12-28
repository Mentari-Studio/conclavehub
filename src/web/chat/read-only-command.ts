/** @fileoverview Does a shell command only look at things? Everything that is not known to is a no. */

/** A reader's flags that write or start something else; long ones by their first letters, as the tools take those too. */
const LOOKS: Record<string, RegExp | undefined> = {
  ls: undefined,
  cat: undefined,
  head: undefined,
  tail: /^(-\w*[fF]|--[fr])/,
  wc: undefined,
  cut: undefined,
  tr: undefined,
  nl: undefined,
  sort: /^(-\w*[oT]|--[oct])/,
  grep: undefined,
  egrep: undefined,
  rg: /^--(pre|hostname-bin)/,
  jq: undefined,
  diff: undefined,
  stat: undefined,
  file: /^(-\w*C|--c)/,
  du: undefined,
  basename: undefined,
  dirname: undefined,
  realpath: undefined,
  pwd: undefined,
  cd: undefined,
  echo: undefined,
  printf: undefined,
  true: undefined,
  test: undefined,
  which: undefined,
  find: /^-(exec|ok|delete|fprint|fls)/,
};
const GIT = new Set(
  'log show diff status rev-parse merge-base ls-files ls-tree blame cat-file shortlog describe grep rev-list name-rev'.split(
    ' '
  )
);
const GIT_WRITES = /^(--ou|-O|--op|--ext)/;

/** The words of each simple command, or null for shell features that can hide another command or write a file. */
function commandsOf(line: string): string[][] | null {
  const out: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" || c === '"') {
      const end = c === "'" ? line.indexOf(c, i + 1) : closingQuote(line, i + 1);
      if (end < 0) return null;
      const text = line.slice(i + 1, end);
      if (c === '"' && /`|\$[({]/.test(text)) return null;
      word = (word ?? '') + text;
      i = end;
    } else if (c === '\\') {
      if (i + 1 >= line.length || line[i + 1] === '\n') return null;
      word = (word ?? '') + line[++i];
    } else if (/[`(){}<#!]/.test(c) || (c === '$' && /[({'"]/.test(line[i + 1] ?? ''))) return null;
    else if (c === '>') {
      // Only output thrown away, or stderr joined to it.
      const to = /^>\s*(\/dev\/null|&[12])(?=[\s;|&]|$)/.exec(line.slice(i));
      if (!to) return null;
      if (word === '1' || word === '2') word = undefined;
      endWord();
      i += to[0].length - 1;
    } else if (/[;|&\n]/.test(c)) {
      endWord();
      if (words.length) out.push(words);
      words = [];
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endWord();
  if (words.length) out.push(words);
  return out;
}

function closingQuote(line: string, from: number): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '"') return i;
  }
  return -1;
}

function gitLooks(args: string[]): boolean {
  let i = 0;
  while (args[i] === '-C' || args[i] === '--no-pager') i += args[i] === '-C' ? 2 : 1;
  const [sub, ...rest] = args.slice(i);
  if (rest.some((a) => GIT_WRITES.test(a))) return false;
  if (sub === 'worktree') return rest[0] === 'list';
  if (sub === 'branch') return rest.every((a) => /^(-a|-r|-v|-vv|-av|--all|--list|--show-current|--verbose)$/.test(a));
  return GIT.has(sub ?? '');
}

/** Pure: true only when every command in `line` is known to read and nothing else. */
export function isReadOnlyCommand(line: string): boolean {
  const all = commandsOf(line);
  if (!all?.length) return false;
  return all.every(([name, ...args]) => {
    if (name === 'git') return gitLooks(args);
    // `sed -n 1,80p file` is how agents read a part; its other scripts can write and run.
    if (name === 'sed')
      return args[0] === '-n' && /^[\d,$p;\s]+$/.test(args[1] ?? '') && !args.slice(2).some((a) => a.startsWith('-'));
    if (!Object.hasOwn(LOOKS, name)) return false;
    const bad = LOOKS[name];
    return !bad || !args.some((a) => bad.test(a));
  });
}

/**
 * How many lines a command can show at most, told from its text: every part must end in `| head -N`, `head -N file` or
 * `sed -n A,Bp file`. Undefined when one does not. shortcut: lines, not characters; count those when a lead reads minified files.
 */
export function linesShown(command: string): number | undefined {
  const parts = command
    .replace(/'[^']*'|"[^"]*"/g, (q) => q.slice(1, -1).replace(/[;|&\n]/g, '_') || '_')
    .replace(/\d?>\s*(\/dev\/null|&\d)/g, '')
    .split(/&&|\|\||[;\n]/)
    .map((p) => p.trim())
    .filter((p) => p && !/^cd(\s|$)/.test(p));
  let sum = 0;
  for (const p of parts) {
    const head = /(?:^|\|)\s*head\s+(?:-n\s*|-)(\d+)(?:\s+[^\s|]+)?$/.exec(p);
    const sed = /(?:^|\|)\s*sed\s+-n\s+(\d+),(\d+)p(?:\s+[^\s|]+)?$/.exec(p);
    if (head) sum += Number(head[1]);
    else if (sed) sum += Math.max(0, Number(sed[2]) - Number(sed[1]) + 1);
    else return undefined;
  }
  return sum;
}
