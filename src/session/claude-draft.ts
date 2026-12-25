/**
 * Claude Code's composer, as read from the screen.
 *
 * While the composer holds unsent text, Claude's approval card loses focus: no
 * option is selected, and Enter would submit the draft instead of answering.
 * The card then ends with "Send or clear your message to answer · ctrl+s to
 * stash", directly above the composer. Ctrl+S sets the draft aside and focuses
 * the card. Claude does not bring the draft back after the card is answered;
 * a second Ctrl+S on the empty composer does.
 */
export interface ClaudeComposer {
  /** Unsent text, or '' when the composer is empty. */
  draft: string;
  /** The footer reports a stashed draft. Stashing again would overwrite it. */
  stashed: boolean;
  /** An approval whose first option is affirmative is waiting on this draft. */
  blocksApproval: boolean;
}

/** Ctrl+S: stash a non-empty composer, restore into an empty one. */
export const CLAUDE_STASH_KEY = '\x13';

// Solid rules only: the card's own command box uses dashed ones.
const RULE_RE = /^\s*─{4,}/u;
const COMPOSER_RE = /^\s*❯(?:\s|$)/u;
const STASH_HINT_RE = /send or clear your message to answer\s*·\s*ctrl\+s to stash$/i;
const FIRST_OPTION_RE = /^\s*1\.\s/;
const FIRST_YES_RE = /^\s*1\.\s+(?:yes|allow|approve|proceed)\b/i;
const MAX_CARD_LINES = 60;
/** Footer rows plus a possible tmux status line. */
const MAX_FOOTER_LINES = 6;

export function readClaudeComposer(screenText: string): ClaudeComposer | null {
  const lines = screenText.split('\n');
  let bottom = lines.length - 1;
  while (bottom >= 0 && !RULE_RE.test(lines[bottom])) bottom--;
  let top = bottom - 1;
  while (top >= 0 && !RULE_RE.test(lines[top])) top--;
  if (top < 0 || !COMPOSER_RE.test(lines[top + 1])) return null;

  const footer = lines.slice(bottom + 1).filter((line) => line.trim());
  if (footer.length > MAX_FOOTER_LINES) return null;

  const draft = lines.slice(top + 1, bottom).join('\n').replace(COMPOSER_RE, '').trim();
  return {
    draft,
    stashed: footer.some((line) => /\bdraft stashed\b/i.test(line)),
    blocksApproval: draft !== '' && endsWithUnfocusedApproval(lines.slice(0, top)),
  };
}

function endsWithUnfocusedApproval(above: string[]): boolean {
  // The hint wraps on narrow (phone-sized) terminals.
  const tail = above.filter((line) => line.trim()).slice(-4).map((line) => line.trim()).join(' ');
  if (!STASH_HINT_RE.test(tail)) return false;

  // Only options of this card count: stop at the rule that opens it.
  for (let i = above.length - 1; i >= Math.max(0, above.length - MAX_CARD_LINES); i--) {
    if (RULE_RE.test(above[i])) return false;
    if (FIRST_OPTION_RE.test(above[i])) return FIRST_YES_RE.test(above[i]);
  }
  return false;
}
