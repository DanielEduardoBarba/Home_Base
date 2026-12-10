import tsParser from "@typescript-eslint/parser";

/** Fixed Code Quality config. Scans pass this file with --config and --no-config-lookup. */
export default [
  { ignores: ["**/node_modules/**", "**/.git/**"] },
  {
    files: ["**/*.{js,mjs,cjs,ts,tsx,jsx}"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      complexity: ["error", 15],
      "max-lines": ["error", { max: 400, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["error", { max: 80, skipBlankLines: true, skipComments: true, IIFEs: true }],
    },
  },
];
