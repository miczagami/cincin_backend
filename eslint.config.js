// ESLint 9 reads only this flat config (`npm run lint`). The API is CommonJS on Node 22.
const { defineConfig } = require("eslint/config");
const js = require("@eslint/js");
const globals = require("globals");

module.exports = defineConfig([
  {
    files: ["**/*.js"],
    plugins: { js },
    extends: ["js/recommended"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: globals.node,
    },
    rules: {
      "no-unused-vars": ["error", {
        // `const { passwordHash, ...user } = row` drops a field on purpose
        ignoreRestSiblings: true,
        // `catch (err) { … }` that only recovers needs no use of err
        caughtErrors: "none",
        // An argument kept for its position, such as Express's error handler's `_next`
        argsIgnorePattern: "^_",
      }],
    },
  },
]);
