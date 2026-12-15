module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests/integration'],
  testMatch: ['**/*.test.ts'],
  testTimeout: 30000,
  maxWorkers: 1,
  // MB-00A: mirror every failure to a GitHub Actions ::error:: annotation —
  // the runner's raw jest log is truncated in the Actions UI and is not
  // machine-readable from outside, so annotations are the diagnosability
  // channel of record for a red integration job.
  reporters: ['default', '<rootDir>/tests/integration/annotationReporter.js'],
};
