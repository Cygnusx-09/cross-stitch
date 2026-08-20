import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'

// Lint config focused on finding REAL problems (dead code, undefined names,
// unsafe patterns) — not style. react-hooks/exhaustive-deps is deliberately
// OFF: App.jsx intentionally drives the hot render path through refs + rAF
// (re-rendering per pointer event killed iPad Safari — see the comments there),
// so "missing dependency" warnings are noise, not bugs.
export default [
  { ignores: ['dist', 'build', 'out', 'node_modules', 'scripts'] },
  {
    files: ['**/*.{js,jsx,mjs}'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      // only the classic rule that catches real bugs. The newer React-Compiler
      // "purity" rules flag Date.now()/Math.random() even inside event handlers
      // (where they're correct), and exhaustive-deps fights the deliberate
      // ref + rAF render path — both are noise here, so both stay off.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'off',
      // unused = dead code; allow leading-underscore + caps (intentional/const).
      // caughtErrors 'none' — `catch (e) {}` with an ignored error is a normal
      // pattern here (best-effort localStorage / parse), not a smell.
      'no-unused-vars': ['warn', { varsIgnorePattern: '^[A-Z_]', argsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
    },
  },
]
