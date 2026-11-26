# Maintaining InstaticKit

How the project is run: what happens to an issue or a pull request, when releases go out, how
security reports are handled, and how we tell whether the project is healthy. It's written for
maintainers, and so contributors know what to expect.

InstaticKit has one maintainer today. The aim is to add more from among regular contributors.

## Principles

- **People's sites come first.** InstaticKit manages real websites and holds credentials for
  real accounts. A bug that can lose data, leak a secret or take a site down beats any feature.
- **Small and dependable over large.** Every capability we add has to be tested against the real
  service and kept working. Saying no, or "not yet", is part of the job.
- **Honest about status.** Something is "tested" only once it has worked against the real
  platform; otherwise it's beta. The README's feature table and the [roadmap](ROADMAP.md) say
  which is which.
- **Written decisions.** Anything that changes the architecture or the security model gets an
  ADR in [docs/adr](docs/adr).

## Issues

Look at new issues at least twice a week. For each one:

1. **Security?** If it describes a vulnerability, ask the reporter to use private reporting
   (see below), hide or edit out the details, and handle it there.
2. **Understand it.** A bug needs the version, where the site runs, and the operation log or
   error. Ask for what's missing; close it after 14 days without an answer, with a note that it
   can be reopened.
3. **Label it:**
   - kind: `bug`, `idea` (from the forms), `docs`, `question` (move these to Discussions);
   - area: `docker`, `railway`, `render`, `agent`, `dashboard`, `install`;
   - `good first issue` for small, well-described changes, with a pointer to the code;
   - `help wanted` for things we'd accept but won't get to soon.
4. **Decide:** confirm and prioritise it, ask a question, or close it with a reason (out of
   scope, duplicate, an Instatic problem: point to Instatic's tracker).

Ideas are welcome but go through the same filter as the [roadmap](ROADMAP.md): does it help
people run Instatic sites, does it keep every site independent of InstaticKit, and can we test
and maintain it.

## Priorities

1. Security problems and anything that loses data.
2. Bugs that break an install, an upgrade or a site.
3. Bugs with a workaround, and docs that are wrong.
4. The roadmap's "Soon after launch" items.
5. Everything else.

Several people hitting the same problem moves it up. A request from one large user doesn't, on
its own.

## Pull requests

- **First reply within a week**, even if it's only "thanks, I'll look at this on Friday".
- **Before reviewing in depth**, check that it's one change, that CI passes, and that a feature
  was agreed in an issue first ([CONTRIBUTING.md](CONTRIBUTING.md) asks for this).
- **Review for:**
  - correctness, including what happens on a retry, a crash halfway, or a provider error;
  - tests at the right level ([docs/testing.md](docs/testing.md)), with fakes that stay
    faithful;
  - secrets: never logged, never in a response, never in an agent command's stored payload;
  - the agent's closed command set and its policy, which must not get weaker;
  - migrations: new ones only, never edits to a released one, and new workspace data included
    in the export ([docs/database.md](docs/database.md));
  - text people will read: short, plain, and saying what to do next;
  - docs and the changelog updated when behaviour changes.
- **Provider changes** must say whether they were tried against a real account. If not, the
  feature stays labelled beta.
- **Merge** with squash, once CI passes and one maintainer has approved. Changes to the agent,
  the security model or the database's rules wait for a second look, from another maintainer
  once there is one, or a day's pause before merging until then.
- Thank people, and credit them in the changelog.

## Releases

- Versions follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor version
  (`0.x.0`) may include breaking changes, always listed under **Upgrading** in the changelog;
  patch versions (`0.x.y`) are fixes only.
- **Cadence:** a patch release when fixes are waiting, usually within a week of the first one;
  a minor release roughly monthly, when there's something worth it. No release for its own sake.
- **Security fixes** go out as a patch release as soon as they're ready.
- Every release is cut from a `main` whose CI passed, including the upgrade test from the
  previous release. The steps are in [docs/releasing.md](docs/releasing.md).
- Only the latest release is supported ([SECURITY.md](SECURITY.md)).
- An upgrade must never need more than running the install script again, unless the changelog's
  **Upgrading** section says otherwise.

## Dependencies

Dependabot opens grouped pull requests weekly for Bun packages, Docker images, Compose and
GitHub Actions.

- **Minor and patch updates:** merge once CI passes; CI covers the real Instatic image and a full
  install.
- **Major updates:** read the release notes, and test by hand what CI doesn't cover (the
  dashboard in a browser, for example).
- **Postgres majors** are excluded on purpose: they need a dump and restore, so they're done by
  hand, with **Upgrading** steps.
- **New dependencies:** prefer none. If one is needed, it must be maintained, small, and under a
  permissive licence (MIT, Apache-2.0, BSD, ISC or similar; no GPL or AGPL).
- **New Instatic releases:** check that the profiles in `packages/instatic` still match
  Instatic's own setup, run the real-Instatic suite against the new version, and update the
  version the profiles were last checked against (`profiles.ts`).

## Security reports

Reports come in through GitHub's private vulnerability reporting ([SECURITY.md](SECURITY.md)).

1. Reply within a week (SECURITY.md promises this), sooner for anything serious.
2. Reproduce it, and agree with the reporter on how severe it is.
3. Fix it in a private fork from the advisory, with a test.
4. Release a patch version, then publish the advisory with credit to the reporter, unless they'd
   rather not be named. Ask for a CVE when it affects people running a release.
5. If secrets may have been exposed, say exactly what someone running InstaticKit should rotate.

Never discuss an unfixed vulnerability in public: not in issues, pull requests, commits or
Discussions.

## Discussions

GitHub Discussions is for questions, ideas and show-and-tell; issues are for confirmed bugs and
agreed work.

- **Q&A:** answer, mark the answer, and turn repeated questions into docs.
- **Ideas:** talk them through; one that's agreed becomes an issue, linked back.
- **Show and tell:** people's setups. These are the best evidence of real use.

## New contributors

- Keep a few `good first issue`s open, each with the files involved and what done looks like.
- CONTRIBUTING.md gets someone from clone to passing checks in minutes; when that breaks, fix it
  first.
- Review a first pull request quickly and kindly; finish small fixes yourself rather than going
  back and forth.
- Someone with several merged pull requests and good judgement in reviews can be asked to become
  a maintainer, starting with triage rights.

## Is the project healthy?

What matters, roughly in order:

- **Independent installs** that keep running: people other than the maintainers using it for
  real sites. Evidence: issues and discussions from them, upgrade questions, show-and-tell posts.
- **Active users** coming back release after release.
- **External contributors** and their merged pull requests.
- **Meaningful issues:** real bugs and real requests, not just questions.
- **Releases** going out on the cadence above, with upgrades that work.
- **Response times:** first replies on issues and pull requests within a week.

Stars and forks are secondary signals at most. We don't claim numbers we can't show.

## Code of conduct

Everyone in the project's spaces follows the [Code of Conduct](CODE_OF_CONDUCT.md). Maintainers
handle reports privately and promptly, and step aside from any report that involves them.
