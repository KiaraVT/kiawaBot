## Summary

<!-- What changes, and why. Name the affected commands, endpoints, or files. -->

## Checks

- [ ] `npm test` passes locally.
- [ ] `python -m unittest discover tests` passes locally.
- [ ] `npm run lint` passes locally.
- [ ] Behaviour is covered by a test, or the change is documented as untestable.
- [ ] No test was weakened, skipped, or deleted.

## Site snapshot

Complete only when `site/**` changes.

- [ ] `npm run export:public` was run on the trusted host.
- [ ] `site/data/public.json` was reviewed for unexpected names and quote bodies.
- [ ] `python scripts/check_public_site.py` passes.

## Compatibility

- [ ] Public interfaces and stored data formats stay compatible, or the break is documented.

## Changelog

- [ ] `CHANGELOG.md` records the change under `## [Unreleased]`, or none is needed.
