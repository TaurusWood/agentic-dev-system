# T1 disposable TypeScript project

The test copies this template into a temporary directory, then copies the
harness package's fixed TypeScript 5.5.4 test dependency into that temporary
consumer with symlinks dereferenced. It never links to a consumer checkout.

T2 owns offline-install coverage. T1 validates TypeScript configuration and
process behavior against this disposable project.
