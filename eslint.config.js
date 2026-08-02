'use strict';
const gts = require('gts');
const {defineConfig} = require('eslint/config');

module.exports = defineConfig([
  {
    ignores: [
      '.claude/',
      'node_modules/',
      'dist/',
      'main.js',
      'coverage/',
      // Committed bundler output, not a source.
      'tests/e2e_runner.js',
      'tests/e2e/fake_plugin/main.js',
      'dumps/',
      'test_vault/',
      'docker-artifacts/',
      'squashfs-root/',
      'esbuild.config.mjs',
      'jest.config.js',
    ],
  },
  ...gts,
  {
    // Tests drive jest mocks and in-page globals that are untyped by nature.
    // Keep src/ strict; relax only these rules here.
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'no-empty': ['error', {allowEmptyCatch: true}],
      '@typescript-eslint/no-unused-vars': ['error', {caughtErrors: 'none'}],
    },
  },
]);
