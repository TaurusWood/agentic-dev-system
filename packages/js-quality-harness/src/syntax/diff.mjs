/**
 * Build a 1-based line index with UTF-16 character offsets for line starts and line content ends.
 */
export function buildLineIndex(text) {
  const lineStarts = [0];
  const lineContentEnds = [];
  const lineTexts = [];

  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x0a) {
      const contentEnd = i > 0 && text.charCodeAt(i - 1) === 0x0d ? i - 1 : i;
      const start = lineStarts[lineStarts.length - 1];
      lineContentEnds.push(contentEnd);
      lineTexts.push(text.slice(start, contentEnd));
      lineStarts.push(i + 1);
    }
  }

  const lastStart = lineStarts[lineStarts.length - 1];
  if (lastStart < text.length) {
    lineContentEnds.push(text.length);
    lineTexts.push(text.slice(lastStart));
  }

  return {
    text,
    lineStarts,
    lineContentEnds,
    lineTexts,
    lineCount: lineTexts.length,
  };
}

/**
 * Return the after-file character offsets representing a pure-deletion (+b,0) gap.
 * Includes both end-of-line-b (before newline) and start-of-line-(b+1) (after newline)
 * so closed-interval boundary checks catch deletions on either edge of a node.
 */
export function getPureDeletionGapOffsets(lineIndex, newStart) {
  if (newStart <= 0) return [0];
  if (newStart > lineIndex.lineCount) return [lineIndex.text.length];
  const contentEnd = lineIndex.lineContentEnds[newStart - 1];
  const afterNewline =
    newStart < lineIndex.lineStarts.length ? lineIndex.lineStarts[newStart] : lineIndex.text.length;
  return contentEnd === afterNewline ? [contentEnd] : [contentEnd, afterNewline];
}

/**
 * Determine whether an AST node intersects any added/modified line range or pure-deletion gap.
 */
export function isNodeCandidateByHunks(node, hunks, afterLineIndex) {
  const startLine = node.loc.start.line;
  const endLine = node.loc.end.line;
  const [startOffset, endOffset] = node.range;

  for (const hunk of hunks) {
    if (hunk.newCount > 0) {
      const hunkEnd = hunk.newStart + hunk.newCount - 1;
      if (hunk.newStart <= endLine && hunkEnd >= startLine) {
        return true;
      }
    } else if (hunk.oldCount > 0 && hunk.newCount === 0) {
      for (const gapOffset of getPureDeletionGapOffsets(afterLineIndex, hunk.newStart)) {
        if (startOffset <= gapOffset && gapOffset <= endOffset) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Map unchanged 1-based line numbers in `after` to their corresponding 1-based line numbers in `before`
 * using Git -U0 hunks and exact line-content verification.
 */
export function buildUnchangedLineMap(hunks, beforeLineIndex, afterLineIndex) {
  const sorted = [...hunks].sort((a, b) => a.newStart - b.newStart || a.oldStart - b.oldStart);
  const afterToBefore = new Map();
  let oldLine = 1;
  let newLine = 1;

  for (const hunk of sorted) {
    const unchangedOldEnd = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const unchangedNewEnd = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    const oldSpan = unchangedOldEnd - oldLine + 1;
    const newSpan = unchangedNewEnd - newLine + 1;
    if (oldSpan < 0 || newSpan < 0 || oldSpan !== newSpan) {
      return new Map();
    }
    for (let i = 0; i < newSpan; i += 1) {
      const bLine = oldLine + i;
      const aLine = newLine + i;
      if (
        bLine <= beforeLineIndex.lineCount &&
        aLine <= afterLineIndex.lineCount &&
        beforeLineIndex.lineTexts[bLine - 1] === afterLineIndex.lineTexts[aLine - 1]
      ) {
        afterToBefore.set(aLine, bLine);
      }
    }
    oldLine = hunk.oldStart + (hunk.oldCount === 0 ? 1 : hunk.oldCount);
    newLine = hunk.newStart + (hunk.newCount === 0 ? 1 : hunk.newCount);
  }

  while (oldLine <= beforeLineIndex.lineCount && newLine <= afterLineIndex.lineCount) {
    if (beforeLineIndex.lineTexts[oldLine - 1] === afterLineIndex.lineTexts[newLine - 1]) {
      afterToBefore.set(newLine, oldLine);
    }
    oldLine += 1;
    newLine += 1;
  }

  return afterToBefore;
}

function findFirstTokenIndex(tokens, startOffset) {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].range[0] < startOffset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findLastTokenIndex(tokens, endOffset) {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].range[1] <= endOffset) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Return the first and last syntax tokens enclosed by `node.range`.
 */
export function getBoundaryTokens(tokens, node) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  const firstIdx = findFirstTokenIndex(tokens, node.range[0]);
  const lastIdx = findLastTokenIndex(tokens, node.range[1]);
  if (firstIdx > lastIdx || firstIdx >= tokens.length || lastIdx < 0) return null;
  const firstToken = tokens[firstIdx];
  const lastToken = tokens[lastIdx];
  if (firstToken.range[0] < node.range[0] || lastToken.range[1] > node.range[1]) {
    return null;
  }
  return { firstToken, lastToken };
}

export function formatTokenSpan(token) {
  return `${token.loc.start.line}:${token.loc.start.column}:${token.loc.end.line}:${token.loc.end.column}`;
}

/**
 * Map a syntax token across unchanged diff lines to its exact `before` span string, or null if touched.
 */
export function mapTokenToBeforeSpan(token, afterToBefore) {
  if (!token) return null;
  const startLine = token.loc.start.line;
  const endLine = token.loc.end.line;
  const beforeStartLine = afterToBefore.get(startLine);
  if (beforeStartLine === undefined) return null;
  for (let line = startLine + 1; line <= endLine; line += 1) {
    if (afterToBefore.get(line) !== beforeStartLine + (line - startLine)) {
      return null;
    }
  }
  const beforeEndLine = beforeStartLine + (endLine - startLine);
  return `${beforeStartLine}:${token.loc.start.column}:${beforeEndLine}:${token.loc.end.column}`;
}
