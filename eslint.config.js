// Correctness-focused lint for the Node ESM sources. Style is deliberately not enforced.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'tests/.tmp/**', 'tests/e2e/results/**', 'tests/fixtures/**', '.claude/**', 'plugins/ai-eos/hooks/live/**', 'plugins/ai-eos/hooks/register.tsx', 'plugins/ai-eos/types/**'] },
  js.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node } },
    linterOptions: { reportUnusedDisableDirectives: 'warn' },
    rules: {
      // Genuine-bug rules stay errors (eslint:recommended). These are advisory in this codebase.
      'no-unused-vars': ['warn', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
      'no-control-regex': 'warn',
      'no-irregular-whitespace': 'warn',
    },
  },
];
