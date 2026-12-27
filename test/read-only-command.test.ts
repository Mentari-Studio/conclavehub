import { expect, it } from 'vitest';
import { isReadOnlyCommand } from '../src/web/chat/read-only-command.js';
import { commandOf } from '../src/web/chat/lead-lock.js';

it('lets commands through that only look', () => {
  for (const c of [
    'git log --oneline --graph --all | head -20 && git status --short',
    'cd "/home/me/my project"; git -C .claude/worktrees/t-1 diff --stat main 2>/dev/null',
    "grep -rn 'a|b > c' src 2>&1 | sort | wc -l",
    "sed -n '10,40p' index.html",
    "find . -name '*.js' -not -path './node_modules/*'",
    'git worktree list; git branch -a -v',
    'cat a.txt > /dev/null',
  ])
    expect(isReadOnlyCommand(c), c).toBe(true);
});

it('refuses everything that writes, runs or hides something', () => {
  for (const c of [
    '',
    'npm test',
    'echo x > index.html',
    'echo x>>index.html',
    'cat a > /dev/nullx',
    'D=$(mktemp -d) && git clone -q . $D',
    'cat "$(touch x)"',
    'cat `touch x`',
    'cat <(touch x)',
    'ls; touch x',
    'ls & touch x',
    'ls\ntouch x',
    'ls \\\n; touch x',
    "sed -i 's/a/b/' index.html",
    "sed -n 'w out' a",
    'sort -o a a',
    'sort --outp=a a',
    'find . -fprint x',
    'find . -exec touch x +',
    'rg --pre ./x a',
    'git diff --output=x',
    'git -c alias.log=!touch log',
    'git merge f6096ea',
    'git branch new',
    'git stash',
    'git worktree add x',
    'env ls',
    'bash -c ls',
    '/tmp/ls',
    "echo 'open",
    "git 'commit' -m x",
    'constructor',
  ])
    expect(isReadOnlyCommand(c), c).toBe(false);
});

it("finds the command in each CLI's payload", () => {
  expect(commandOf({ tool_input: { command: 'ls' } })).toBe('ls');
  expect(commandOf({ tool_input: { command: ['bash', '-lc', 'ls'] } })).toBe('ls');
  expect(commandOf({ toolCall: { args: { CommandLine: 'ls' } } })).toBe('ls');
  expect(commandOf({ tool_name: 'Bash' })).toBeUndefined();
});
