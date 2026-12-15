module.exports = {
  env: { node: true, browser: false },
  globals: { globalThis: 'readonly' },
  rules: {
    'no-restricted-syntax': ['error', 'ForInStatement', 'LabeledStatement', 'WithStatement'],
    'no-console': ['error', { allow: ['error', 'info'] }],
    // The SDK exposes these paths through package exports, not physical root files.
    'import/no-unresolved': ['error', { ignore: ['^@modelcontextprotocol/sdk/', '^@cloudflare/playwright$'] }],
    'import/extensions': ['error', { js: 'always', cfworker: 'never' }],
  },
};
