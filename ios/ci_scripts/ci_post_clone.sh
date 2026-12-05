#!/bin/bash
set -euo pipefail

cd "$CI_PRIMARY_REPOSITORY_PATH/ios"
if ! command -v xcodegen >/dev/null; then
    brew install xcodegen
fi

# Keep the app, widget, and Watch build numbers in sync.
if [[ -n "${CI_BUILD_NUMBER:-}" ]]; then
    sed -i '' -E "s/^([[:space:]]*CURRENT_PROJECT_VERSION:).*/\\1 $CI_BUILD_NUMBER/" project.yml
fi

# Generate the project and its shared scheme before Xcode builds.
xcodegen generate
