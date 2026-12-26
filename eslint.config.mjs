import typescriptEslint from "typescript-eslint";

export default [
  {
    ignores: ["out/**", "out-tsc/**", "node_modules/**", ".vscode-test/**", "tests/fixtures/malformed/**"],
  },
  {
    files: ["**/*.{ts,tsx}"],
    plugins: {
      "@typescript-eslint": typescriptEslint.plugin,
    },
    languageOptions: {
      parser: typescriptEslint.parser,
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      "@typescript-eslint/naming-convention": [
        "warn",
        {
          selector: "import",
          format: ["camelCase", "PascalCase"],
        },
      ],
      curly: "warn",
      eqeqeq: "warn",
      "no-throw-literal": "warn",
      semi: "warn",
    },
  },
  {
    // tsconfig.json has DOM types (tests render webview components), so the
    // compiler no longer stops extension-host code from using browser globals.
    // The extension host has no `window`: keep DOM globals to src/webview.
    files: ["src/**/*.{ts,tsx}", "shared/**/*.ts"],
    ignores: ["src/webview/**"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["window", "document", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage", "HTMLElement", "Element"].map(
          (name) => ({ name, message: "Browser global: only available in src/webview, not the extension host." }),
        ),
      ],
    },
  },
];
