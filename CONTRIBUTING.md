# Contributing

Issues and focused pull requests are welcome.

Before opening a change:

1. State the observable problem and the smallest case that reproduces it.
2. Keep the read-only and public-repository boundary intact.
3. Add a regression test when behavior changes.
4. Run the Python and Node test suites.
5. Do not include credentials, private repository data, local usernames, or
   machine-specific paths in committed files.

```sh
python3 -m unittest discover -s tests -v
node --test tests/site.test.mjs
node --check site/core.js
node --check site/app.js
```

Project content written with AI assistance must disclose that assistance in the
contribution or pull request. Fabricated endorsements, undisclosed automation,
and star or follower solicitation are not accepted.
