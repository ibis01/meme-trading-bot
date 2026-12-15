/**
 * Jest reporter for the integration suite: emits every failing test as a
 * GitHub Actions `::error::` annotation carrying the test name and the head
 * of its failure message. The raw jest log is truncated in the Actions UI,
 * so these annotations are the reliable diagnosability channel for a red
 * integration job on a runner we cannot SSH into.
 */
class AnnotationReporter {
  // eslint-disable-next-line no-useless-constructor,no-empty-function
  constructor(_globalConfig, _options) {}

  onRunComplete(_contexts, results) {
    const failures = [];
    for (const suite of results.testResults || []) {
      for (const t of suite.testResults || []) {
        if (t.status === 'failed') {
          failures.push({ suite: suite.name, test: t.fullName, messages: t.failureMessages || [] });
        }
      }
      if (suite.status === 'failed' && (suite.testResults || []).length === 0) {
        // Suite-level failure (import error, beforeAll crash before any test).
        const msg = (suite.message || '').split('\n').slice(0, 8).join(' | ');
        // eslint-disable-next-line no-console
        console.error(`::error::SUITE_FAILED ${suite.name.replace(/^.*tests\//, 'tests/')} :: ${msg.slice(0, 400)}`);
      }
    }
    for (const f of failures) {
      const head = (f.messages[0] || 'no failure message')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .slice(0, 8)
        .join(' | ');
      // eslint-disable-next-line no-console
      console.error(
        `::error::TEST_FAILED ${f.test} :: ${head.slice(0, 400)}`,
      );
    }
    if (results.numFailedTests > 0 || results.numFailedTestSuites > 0) {
      // eslint-disable-next-line no-console
      console.error(
        `::error::INTEGRATION_SUMMARY failed_tests=${results.numFailedTests} failed_suites=${results.numFailedTestSuites} passed=${results.numPassedTests}`,
      );
    }
  }
}

module.exports = AnnotationReporter;
