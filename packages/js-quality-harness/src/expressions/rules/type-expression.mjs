const typeWrappers = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

export function unwrapTypeExpression(expression) {
  let value = expression;
  while (typeWrappers.has(value?.type)) value = value.expression;
  return value;
}
