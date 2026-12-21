# T1 disposable TypeScript project

The test copies this template into a temporary directory, then copies the
harness package's local TypeScript dependency into that temporary consumer
with symlinks dereferenced. It never links to a consumer checkout.

T1 validates TypeScript configuration, compiler capability checks, Monorepo
resolution/anti-escape, and process behavior against this disposable project.
