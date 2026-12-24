export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Limit consecutive comment lines.",
    },
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const max = context.options[0]?.max ?? 10;
    return {
      Program() {
        const comments = context.sourceCode?.getAllComments?.() ?? [];
        if (comments.length === 0) return;

        let groupStart = null;
        let groupEndLine = 0;
        let groupLineCount = 0;

        const flush = () => {
          if (groupStart && groupLineCount > max) {
            context.report({
              loc: {
                start: groupStart.loc.start,
                end: { line: groupEndLine, column: 0 },
              },
              message: `Consecutive comment block spans ${groupLineCount} lines; maximum allowed is ${max}.`,
            });
          }
        };

        for (const comment of comments) {
          const startLine = comment.loc.start.line;
          const endLine = comment.loc.end.line;
          const lines = endLine - startLine + 1;
          if (!groupStart) {
            groupStart = comment;
            groupEndLine = endLine;
            groupLineCount = lines;
          } else if (startLine <= groupEndLine + 1) {
            groupEndLine = Math.max(groupEndLine, endLine);
            groupLineCount = groupEndLine - groupStart.loc.start.line + 1;
          } else {
            flush();
            groupStart = comment;
            groupEndLine = endLine;
            groupLineCount = lines;
          }
        }
        flush();
      },
    };
  },
};
