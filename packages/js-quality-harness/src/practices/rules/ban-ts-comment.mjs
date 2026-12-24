const BANNED_TS_COMMENT_RE = /@ts-(ignore|nocheck)\b/;

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow @ts-ignore and @ts-nocheck comments (@ts-expect-error is tracked in Tier B probe).",
    },
    schema: [],
  },
  create(context) {
    return {
      Program() {
        const comments = context.sourceCode?.getAllComments?.() ?? [];
        for (const comment of comments) {
          const match = BANNED_TS_COMMENT_RE.exec(comment.value);
          if (match) {
            context.report({
              loc: comment.loc,
              message: `Directive '@ts-${match[1]}' is disallowed; fix the underlying type error or use tracked '@ts-expect-error'.`,
            });
          }
        }
      },
    };
  },
};
