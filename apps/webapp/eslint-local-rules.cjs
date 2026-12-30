// Custom ESLint rules - Updated to support ternary expressions
module.exports = {
  "require-satisfies-on-nested-prisma-selects": require("./eslint-local-rules/require-satisfies-on-nested-prisma-selects.cjs"),
  "require-deleted-at-check-on-custom-field-queries": require("./eslint-local-rules/require-deleted-at-check-on-custom-field-queries.cjs"),
  "require-meta-export-in-routes": require("./eslint-local-rules/require-meta-export-in-routes.cjs"),
  "require-react-import-when-using-namespace": require("./eslint-local-rules/require-react-import-when-using-namespace.cjs"),
  "require-button-type": require("./eslint-local-rules/require-button-type.cjs"),
  "require-org-scope-on-id-queries": require("./eslint-local-rules/require-org-scope-on-id-queries.cjs"),
  "require-complete-404-shape": require("./eslint-local-rules/require-complete-404-shape.cjs"),
  "no-test-files-in-routes": require("./eslint-local-rules/no-test-files-in-routes.cjs"),
  "no-direct-role-checks": require("./eslint-local-rules/no-direct-role-checks.cjs"),
  "no-hand-coerced-numeric-transform": require("./eslint-local-rules/no-hand-coerced-numeric-transform.cjs"),
  "require-archived-at-check-on-asset-queries": require("./eslint-local-rules/require-archived-at-check-on-asset-queries.cjs"),
  "no-hardcoded-colors": require("./eslint-local-rules/no-hardcoded-colors.cjs"),
  "no-unsafe-redirect": require("./eslint-local-rules/no-unsafe-redirect.cjs"),
};
