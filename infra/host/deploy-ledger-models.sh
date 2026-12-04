#!/usr/bin/env bash
# Self-deploy for FinTekkers/ledger-models (proto models published for Java,
# Python, Rust and JS), called by Horizon's release webhook with the release
# tag. Pushes the next vX.Y.Z tag, which runs the repo's publish workflows,
# and waits for them. The steps live in deploy-publish-release.sh.
#
# Maven Central (maven-central.yml) still runs on every tag but no longer
# gates the deploy (owner, 28 Nov 2026): FinTekkers' Java services take
# ledger-models from GitHub Packages (maven-publish.yml, LS-226), and Sonatype's
# monthly release limit failed v1.1.65 and v1.1.68 although every registry the
# services use had published. A Maven Central failure shows in GitHub Actions.
#
# The JS package on GitHub Packages (npm-publish.yml) doesn't gate it either
# (owner, 4 Dec 2026): every JS consumer installs from npmjs.org
# (npmjs-publish.yml), and LM-540's deploy timed out waiting on that unused
# copy while GitHub Actions was slow. ledger-models removes the workflow.
export DEPLOY_NAME=ledger-models
export DEPLOY_REPO_DIR=/opt/fintekkers/ledger-models
export DEPLOY_GITHUB_REPO=FinTekkers/ledger-models
export DEPLOY_REQUIRED_WORKFLOWS='cargo-publish.yml pypi-publish.yml npmjs-publish.yml maven-publish.yml'
export DEPLOY_STARTED_WORKFLOWS=''
exec "$(dirname "${BASH_SOURCE[0]}")/deploy-publish-release.sh" "$@"
