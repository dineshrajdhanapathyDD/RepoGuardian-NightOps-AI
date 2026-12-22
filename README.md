# RepoGuardian NightOps AI

RepoGuardian NightOps AI is a work in progress: agents fix SonarQube issues overnight with Tirion on Omega and never merge.

## Prerequisites

- Node.js 22.18 or later
- Tirion
- A SonarQube Cloud project

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a local environment file and fill in the required values:

   ```bash
   cp .env.example .env
   ```

## Commands

```bash
npm test
npm run typecheck
npm run lint
```

## Quality

This project is analyzed by SonarQube Cloud on every push and pull request through `.github/workflows/sonar.yml`. The SonarQube Cloud project key is `dineshrajdhanapathyDD_RepoGuardian-NightOps-AI`.

The quality gate must pass on `main`. The coverage threshold is 80% for `src`. A repository secret named `SONAR_TOKEN` is required for the analysis workflow.
