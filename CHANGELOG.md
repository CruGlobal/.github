# Changelog

## [2.29.1](https://github.com/CruGlobal/.github/compare/v2.29.0...v2.29.1) (2026-12-28)


### Bug Fixes

* **v2:** announce a failed build of an app that runs only on stage ([#617](https://github.com/CruGlobal/.github/issues/617)) ([2643bf5](https://github.com/CruGlobal/.github/commit/2643bf57512e0e784be21ff58056e2b62d8aa5df))

## [2.29.0](https://github.com/CruGlobal/.github/compare/v2.28.0...v2.29.0) (2026-12-23)


### Features

* **v2:** let stage-less Cloud Run apps verify a candidate ([#615](https://github.com/CruGlobal/.github/issues/615)) ([d485565](https://github.com/CruGlobal/.github/commit/d4855655439586d91c7ae4e44307b4e3f68702d7))


### Bug Fixes

* **dependabot:** pin the security-patch gate to the commit it checked ([#613](https://github.com/CruGlobal/.github/issues/613)) ([6611dc3](https://github.com/CruGlobal/.github/commit/6611dc354f9ea461757219a7e63927ee16e45b15))

## [2.28.0](https://github.com/CruGlobal/.github/compare/v2.27.0...v2.28.0) (2026-12-15)


### Features

* **v2:** let a hotfix start its branch again from what production runs ([#608](https://github.com/CruGlobal/.github/issues/608)) ([28c08ab](https://github.com/CruGlobal/.github/commit/28c08aba63f79c65e8c4afbf27fb135c6c5145cd))


### Bug Fixes

* **v1:** refuse v1 ECS deploys to apps on pipeline v2 (main copy) ([#610](https://github.com/CruGlobal/.github/issues/610)) ([07fff1b](https://github.com/CruGlobal/.github/commit/07fff1bc2d94d3414e23e656bf06f9ec256a5bcc))
* **v2:** refuse a hotfix push a ruleset blocks, and lead workflow refusals with the normal release ([#607](https://github.com/CruGlobal/.github/issues/607)) ([41d5c64](https://github.com/CruGlobal/.github/commit/41d5c64db33d829cb584c45714413bd5205ccbcf))
* **v2:** stop publishing the IAP sign-in page ([#606](https://github.com/CruGlobal/.github/issues/606)) ([7993b57](https://github.com/CruGlobal/.github/commit/7993b57b59e23e37158556dc3816848f7cd1eb11))

## [2.27.0](https://github.com/CruGlobal/.github/compare/v2.26.0...v2.27.0) (2026-12-14)


### Features

* **v2:** build the newest commit whose CI passed, never one still being tested ([#604](https://github.com/CruGlobal/.github/issues/604)) ([389a263](https://github.com/CruGlobal/.github/commit/389a2637b5797cc972072190b37dc2b546e836fb))

## [2.26.0](https://github.com/CruGlobal/.github/compare/v2.25.1...v2.26.0) (2026-12-11)


### Features

* **v2:** start an app's workflow after each stage deploy ([#599](https://github.com/CruGlobal/.github/issues/599)) ([e68ce73](https://github.com/CruGlobal/.github/commit/e68ce73fe465a9ab9dc4e201521760e7ad44a654))

## [2.25.1](https://github.com/CruGlobal/.github/compare/v2.25.0...v2.25.1) (2026-12-01)


### Bug Fixes

* **node-security:** skip Semgrep's action tag pinning rule by default ([#595](https://github.com/CruGlobal/.github/issues/595)) ([56896e2](https://github.com/CruGlobal/.github/commit/56896e2225c9c321c5c2db581a79db64cf2bdee1))
* update dependency &lt;code&gt;@​eslint/config-array&lt;/code&gt; to ^0.23.7 (&lt;a ([d18b363](https://github.com/CruGlobal/.github/commit/d18b363cb29907e7ea808cd0cd241e73f6f3fc50))

## [2.25.0](https://github.com/CruGlobal/.github/compare/v2.24.1...v2.25.0) (2026-11-18)


### Features

* **v2:** let hotfix push the hotfix branch as a GitHub App ([#591](https://github.com/CruGlobal/.github/issues/591)) ([15d798e](https://github.com/CruGlobal/.github/commit/15d798ea80ad98cd1be037de7c7f9d413bbc6ee2))

## [2.24.1](https://github.com/CruGlobal/.github/compare/v2.24.0...v2.24.1) (2026-11-17)


### Bug Fixes

* **v2:** skip a stage deploy of a candidate older than the one running ([#587](https://github.com/CruGlobal/.github/issues/587)) ([6394308](https://github.com/CruGlobal/.github/commit/63943080941d018901ea76acc9ffca0588bf1404))

## [2.24.0](https://github.com/CruGlobal/.github/compare/v2.23.0...v2.24.0) (2026-11-16)


### Features

* **v2:** let the dispatch action start a candidate deploy through the deploy gate ([#584](https://github.com/CruGlobal/.github/issues/584)) ([3fd0e21](https://github.com/CruGlobal/.github/commit/3fd0e216413193a969480a96eb6b4100c0b0a387))


### Bug Fixes

* **v2:** classify releases with more than 300 changed files ([#585](https://github.com/CruGlobal/.github/issues/585)) ([3d91799](https://github.com/CruGlobal/.github/commit/3d9179980e13daa6f2083e0462bb87736962a679))

## [2.23.0](https://github.com/CruGlobal/.github/compare/v2.22.0...v2.23.0) (2026-11-13)


### Features

* **pr-guard:** set the tier from CODEOWNERS instead of a separate path list ([#581](https://github.com/CruGlobal/.github/issues/581)) ([afc86de](https://github.com/CruGlobal/.github/commit/afc86deb8a4ad0866234ad93d80075efd72724f9))


### Bug Fixes

* **v2:** point the release-candidate notice at cru app promote ([#582](https://github.com/CruGlobal/.github/issues/582)) ([072aec3](https://github.com/CruGlobal/.github/commit/072aec3ef2334031f10be36368df8d4fdfafb253))

## [2.22.0](https://github.com/CruGlobal/.github/compare/v2.21.0...v2.22.0) (2026-11-12)


### Features

* add reusable pull request check workflows ([#577](https://github.com/CruGlobal/.github/issues/577)) ([76254ae](https://github.com/CruGlobal/.github/commit/76254ae5f537f46c74890213cd83cf551271d8e8))


### Bug Fixes

* **v2:** name who promoted a release again in its GitHub Release ([#579](https://github.com/CruGlobal/.github/issues/579)) ([657e6de](https://github.com/CruGlobal/.github/commit/657e6dee25c1c44fa5293c5bf53d95dd2fb53372))

## [2.21.0](https://github.com/CruGlobal/.github/compare/v2.20.0...v2.21.0) (2026-11-12)


### Features

* **v2:** pass break-glass-team and allow-push-access through promote, rollback and hotfix ([#575](https://github.com/CruGlobal/.github/issues/575)) ([cb243c6](https://github.com/CruGlobal/.github/commit/cb243c63bb2cc612e6f66cd94c209aff8d99efc1))
* **v2:** send the deploy gate requester to Flightdeck release events as requested_by ([#576](https://github.com/CruGlobal/.github/issues/576)) ([6d6060d](https://github.com/CruGlobal/.github/commit/6d6060d5f3f3e83e5a8d602b79335d0f1a0210e5))


### Bug Fixes

* **v2:** name a deploy gate requester without their email domain in public release notes ([#574](https://github.com/CruGlobal/.github/issues/574)) ([740637a](https://github.com/CruGlobal/.github/commit/740637a3042401786b46ee0e71278c363fb1cb8e))

## [2.20.0](https://github.com/CruGlobal/.github/compare/v2.19.0...v2.20.0) (2026-11-11)


### Features

* **v2:** claim the deploy gate's one-time request ids through the gate ([#571](https://github.com/CruGlobal/.github/issues/571)) ([dd24e45](https://github.com/CruGlobal/.github/commit/dd24e451a55d5d179d689b8c874658190e81c686))
* **v2:** pass the deploy gate's signed request through promote, rollback and hotfix ([#573](https://github.com/CruGlobal/.github/issues/573)) ([49ea0fc](https://github.com/CruGlobal/.github/commit/49ea0fcfcf9fdb754feaea59b40b973c50e94f6a))

## [2.19.0](https://github.com/CruGlobal/.github/compare/v2.18.0...v2.19.0) (2026-11-10)


### Features

* **v2:** let authorize-actor accept a signed request from a deploy gate ([#568](https://github.com/CruGlobal/.github/issues/568)) ([f7d3afc](https://github.com/CruGlobal/.github/commit/f7d3afc9cfc07aa8247d17f5b29ccc8d444ed6d0))

## [2.18.0](https://github.com/CruGlobal/.github/compare/v2.17.0...v2.18.0) (2026-11-05)


### Features

* **build:** add an opt-in cache-mode input to the v1 build workflows ([#563](https://github.com/CruGlobal/.github/issues/563)) ([d16ae90](https://github.com/CruGlobal/.github/commit/d16ae90634084e4131775b1f1786cfd22192f8e7))
* **v2:** let a static site serve its source maps from the bucket ([#565](https://github.com/CruGlobal/.github/issues/565)) ([94caf88](https://github.com/CruGlobal/.github/commit/94caf88f46358522508722cd92d2a44cb254908e))

## [2.17.0](https://github.com/CruGlobal/.github/compare/v2.16.0...v2.17.0) (2026-11-05)


### Features

* **v2:** deploy static sites to S3 and CloudFront ([#560](https://github.com/CruGlobal/.github/issues/560)) ([f9cf9cd](https://github.com/CruGlobal/.github/commit/f9cf9cd00503a6b63d1537665c6f0a450b35c3e9))


### Bug Fixes

* **v2:** make the hotfix merge-driver messages true ([#561](https://github.com/CruGlobal/.github/issues/561)) ([41da251](https://github.com/CruGlobal/.github/commit/41da251139ae2ac3b8efa3133aa90b1fb2813a3d))
* **v2:** put time limits on the reads inside the deploy lock ([#559](https://github.com/CruGlobal/.github/issues/559)) ([cba71b2](https://github.com/CruGlobal/.github/commit/cba71b22000f5b6bb5dd9dc37c8bb640b68cb924))

## [2.16.0](https://github.com/CruGlobal/.github/compare/v2.15.0...v2.16.0) (2026-11-04)


### Features

* **v2:** say in Slack when a candidate or a release is a hotfix ([#556](https://github.com/CruGlobal/.github/issues/556)) ([94ca37a](https://github.com/CruGlobal/.github/commit/94ca37a89f792ffdc9635ccac5901843ca0fac81))


### Bug Fixes

* **v2:** build a hand-pushed hotfix branch whose cherry-pick changes a workflow file ([#557](https://github.com/CruGlobal/.github/issues/557)) ([12a9cc5](https://github.com/CruGlobal/.github/commit/12a9cc5aea0eb979765447640951d9681ddf60ae))
* **v2:** give every pipeline v2 job a time limit and announce timeouts ([#554](https://github.com/CruGlobal/.github/issues/554)) ([9019ae9](https://github.com/CruGlobal/.github/commit/9019ae95abaaf61b2513d593d1a6f172979d7b63))

## [2.15.0](https://github.com/CruGlobal/.github/compare/v2.14.3...v2.15.0) (2026-11-03)


### Features

* add a flightdeck-sourcemaps action for apps that deploy outside pipeline v2 ([#550](https://github.com/CruGlobal/.github/issues/550)) ([12adb50](https://github.com/CruGlobal/.github/commit/12adb5044b4c615afa1fea0a76979ef5c5c10beb))
* **v2:** hotfix builds from the live production release ([#552](https://github.com/CruGlobal/.github/issues/552)) ([b029e57](https://github.com/CruGlobal/.github/commit/b029e5729f08796c7ea5b766c17eec251cf31232))
* **v2:** record a deploy an app made outside pipeline v2 ([#551](https://github.com/CruGlobal/.github/issues/551)) ([6bd68a2](https://github.com/CruGlobal/.github/commit/6bd68a2f6939b6c8441013359d91224769df4d89))

## [2.14.3](https://github.com/CruGlobal/.github/compare/v2.14.2...v2.14.3) (2026-10-30)


### Bug Fixes

* **cloudrun:** ride out a lost wait on a Cloud Run operation ([#547](https://github.com/CruGlobal/.github/issues/547)) ([dcb1570](https://github.com/CruGlobal/.github/commit/dcb1570c517a32db9326b5c0d99dc70bf5c4b256))

## [2.14.2](https://github.com/CruGlobal/.github/compare/v2.14.1...v2.14.2) (2026-10-27)


### Bug Fixes

* **v2:** read SET, quoted semicolons and multi-action ALTER TABLE correctly in rollback-safety ([#543](https://github.com/CruGlobal/.github/issues/543)) ([184a1fc](https://github.com/CruGlobal/.github/commit/184a1fc443a6ab117e3dd9a7c5104b5283c8e9d3))

## [2.14.1](https://github.com/CruGlobal/.github/compare/v2.14.0...v2.14.1) (2026-10-22)


### Bug Fixes

* **build:** log in to ECR Public in the v1 build workflows ([#541](https://github.com/CruGlobal/.github/issues/541)) ([1118023](https://github.com/CruGlobal/.github/commit/11180237d68a17a63293decbb6b019369ea129c6))

## [2.14.0](https://github.com/CruGlobal/.github/compare/v2.13.0...v2.14.0) (2026-10-22)


### Features

* **v2:** let an allowlisted automation account promote one exact candidate ([#538](https://github.com/CruGlobal/.github/issues/538)) ([d31bb05](https://github.com/CruGlobal/.github/commit/d31bb052375f2f95560e24b278dc339c09ff35e5))

## [2.13.0](https://github.com/CruGlobal/.github/compare/v2.12.0...v2.13.0) (2026-10-14)


### Features

* **v2:** deploy-cloudrun publishes the app's API Gateway config ([#450](https://github.com/CruGlobal/.github/issues/450)) ([d5f7461](https://github.com/CruGlobal/.github/commit/d5f7461a1d9fb9f833c1fd2befdb17411f730aa5))

## [2.12.0](https://github.com/CruGlobal/.github/compare/v2.11.0...v2.12.0) (2026-10-07)


### Features

* **lambda:** roll back through a live alias at once, and prune old versions ([#531](https://github.com/CruGlobal/.github/issues/531)) ([1ebd736](https://github.com/CruGlobal/.github/commit/1ebd736ad13ee10a043fc22ac50e4e544bfaa046))

## [2.11.0](https://github.com/CruGlobal/.github/compare/v2.10.0...v2.11.0) (2026-10-02)


### Features

* **lambda:** deploy a function with a live alias through a published version ([#529](https://github.com/CruGlobal/.github/issues/529)) ([17c6290](https://github.com/CruGlobal/.github/commit/17c62909f0a4f5bb04d5b57ce893408e7c92f10a))

## [2.10.0](https://github.com/CruGlobal/.github/compare/v2.9.2...v2.10.0) (2026-10-02)


### Features

* **ecs:** deploy and release companion images with the app ([#524](https://github.com/CruGlobal/.github/issues/524)) ([275b23c](https://github.com/CruGlobal/.github/commit/275b23cc5e94230f2e820cf93cfe5edf52c96aae))

## [2.9.2](https://github.com/CruGlobal/.github/compare/v2.9.1...v2.9.2) (2026-09-29)


### Bug Fixes

* pass expressions to run: scripts through env ([#519](https://github.com/CruGlobal/.github/issues/519)) ([5fe0800](https://github.com/CruGlobal/.github/commit/5fe0800c83f81379949126aff33a6ef82bfce326))
* **v2:** log in to ECR Public before building, so base-image pulls don't hit the anonymous data limit ([#520](https://github.com/CruGlobal/.github/issues/520)) ([9d3fcaa](https://github.com/CruGlobal/.github/commit/9d3fcaa2e75c831824a48ae771b9f5d4a2ac7cbc))

## [2.9.1](https://github.com/CruGlobal/.github/compare/v2.9.0...v2.9.1) (2026-09-28)


### Bug Fixes

* **v2:** wait for each ECS rollout to land, and send the services back when it ends short ([#514](https://github.com/CruGlobal/.github/issues/514)) ([6b36a97](https://github.com/CruGlobal/.github/commit/6b36a97658e618e36f36241a68fc586388a3f450))

## [2.9.0](https://github.com/CruGlobal/.github/compare/v2.8.1...v2.9.0) (2026-09-28)


### Features

* **v2:** record who started each attempt in the deployment ledger ([#512](https://github.com/CruGlobal/.github/issues/512)) ([0814418](https://github.com/CruGlobal/.github/commit/0814418a5f62548449493db458ae9a09f112d81f))

## [2.8.1](https://github.com/CruGlobal/.github/compare/v2.8.0...v2.8.1) (2026-09-28)


### Bug Fixes

* **v2:** wait for a rollout that outlives its operation, and stop it when it ends short ([#510](https://github.com/CruGlobal/.github/issues/510)) ([43ddd9d](https://github.com/CruGlobal/.github/commit/43ddd9d541d00c121dca86d0cde3258900d14ecb))

## [2.8.0](https://github.com/CruGlobal/.github/compare/v2.7.1...v2.8.0) (2026-09-28)


### Features

* **v2:** send who ran it, the run and the digest with each release event, and link changelogs to Flightdeck ([#507](https://github.com/CruGlobal/.github/issues/507)) ([15836a4](https://github.com/CruGlobal/.github/commit/15836a4f60da207c05f7bc3938ced775d9ff1ebd))


### Bug Fixes

* **v2:** resolve the Cloud Run image that is serving, not the template ([#508](https://github.com/CruGlobal/.github/issues/508)) ([6acf6ca](https://github.com/CruGlobal/.github/commit/6acf6ca41e34606f68f5a0f1700bec85a18df8ae))

## [2.7.1](https://github.com/CruGlobal/.github/compare/v2.7.0...v2.7.1) (2026-09-28)


### Bug Fixes

* **v2:** check who started each promote and rollback attempt ([#505](https://github.com/CruGlobal/.github/issues/505)) ([31278ea](https://github.com/CruGlobal/.github/commit/31278ea22ee16f76e60e4c58c7d055ad24557f6c))

## [2.7.0](https://github.com/CruGlobal/.github/compare/v2.6.0...v2.7.0) (2026-09-24)


### Features

* **v2:** let automation actors dispatch rollbacks, and refuse stale ones ([#502](https://github.com/CruGlobal/.github/issues/502)) ([4894659](https://github.com/CruGlobal/.github/commit/4894659e84334503a904eaa1e2474b018beb2454))

## [2.6.0](https://github.com/CruGlobal/.github/compare/v2.5.2...v2.6.0) (2026-09-15)


### Features

* **v2:** upload browser source maps on ECS deploys ([#498](https://github.com/CruGlobal/.github/issues/498)) ([7af92dd](https://github.com/CruGlobal/.github/commit/7af92dd43d6d4bbdf75160d20018ae5d9bc2a270))

## [2.5.2](https://github.com/CruGlobal/.github/compare/v2.5.1...v2.5.2) (2026-09-14)


### Bug Fixes

* **v2:** withdraw a stored rollback verdict when the classifier returns unclassified ([#495](https://github.com/CruGlobal/.github/issues/495)) ([8479b88](https://github.com/CruGlobal/.github/commit/8479b88ec34a1a6b4906076c796081f20bbc0b3f))

## [2.5.1](https://github.com/CruGlobal/.github/compare/v2.5.0...v2.5.1) (2026-09-14)


### Bug Fixes

* **v2:** stop mis-reading assignments as calls in migration classification ([#494](https://github.com/CruGlobal/.github/issues/494)) ([af826ac](https://github.com/CruGlobal/.github/commit/af826aced2010bfa66d2b503cc9259a24d5517ab))

## [2.5.0](https://github.com/CruGlobal/.github/compare/v2.4.0...v2.5.0) (2026-09-11)


### Features

* **v2:** record candidate deploys on the Flightdeck release timeline ([#492](https://github.com/CruGlobal/.github/issues/492)) ([dca9819](https://github.com/CruGlobal/.github/commit/dca9819e2c3afca08375af36748dde22998ac155))

## [2.4.0](https://github.com/CruGlobal/.github/compare/v2.3.1...v2.4.0) (2026-09-11)


### Features

* **v2:** upload browser source maps from the app image on Cloud Run deploys ([#489](https://github.com/CruGlobal/.github/issues/489)) ([9b78d4f](https://github.com/CruGlobal/.github/commit/9b78d4f5f9f6e6f05c49ea78de99701b0e8e940b))


### Bug Fixes

* **v2:** promote and rollback read the app repo from app-info ([#491](https://github.com/CruGlobal/.github/issues/491)) ([762cfd5](https://github.com/CruGlobal/.github/commit/762cfd5b61b98f0a8317ff6ebc96110067b137f9))

## [2.3.1](https://github.com/CruGlobal/.github/compare/v2.3.0...v2.3.1) (2026-09-09)


### Bug Fixes

* **gcp:** stop waiting two hours on a db-migrate execution that never starts ([#487](https://github.com/CruGlobal/.github/issues/487)) ([fa873da](https://github.com/CruGlobal/.github/commit/fa873dab489a830a5348f58bc0b82cd0ba3e6988))

## [2.3.0](https://github.com/CruGlobal/.github/compare/v2.2.0...v2.3.0) (2026-09-08)


### Features

* **build-candidate:** pass GIT_SHA as a Docker build arg ([#485](https://github.com/CruGlobal/.github/issues/485)) ([a876fe9](https://github.com/CruGlobal/.github/commit/a876fe9f34b9b22a2f025540b89d428bdf4a2977))

## [2.2.0](https://github.com/CruGlobal/.github/compare/v2.1.3...v2.2.0) (2026-09-08)


### Features

* **v2:** record release events in Flightdeck from promote and rollback ([#480](https://github.com/CruGlobal/.github/issues/480)) ([78102da](https://github.com/CruGlobal/.github/commit/78102da6712c4ea629ce10e9d1a367d73535bc28))

## [2.1.3](https://github.com/CruGlobal/.github/compare/v2.1.2...v2.1.3) (2026-09-04)


### Bug Fixes

* forward-port --provenance=false to the v1-style build workflows on the v2 line ([#479](https://github.com/CruGlobal/.github/issues/479)) ([ee6b55d](https://github.com/CruGlobal/.github/commit/ee6b55d2ee40f186ba7e8f830a0b68f631a7da63))
* no-change guard reports an absent sha tag as found=false instead of an error ([#477](https://github.com/CruGlobal/.github/issues/477)) ([b1e16b4](https://github.com/CruGlobal/.github/commit/b1e16b405f0672e84520ce4521ce8943286026bf))

## [2.1.2](https://github.com/CruGlobal/.github/compare/v2.1.1...v2.1.2) (2026-08-26)


### Bug Fixes

* comment lines inside DOCKER_ARGS block scalars broke every build ([#471](https://github.com/CruGlobal/.github/issues/471)) ([f1ea980](https://github.com/CruGlobal/.github/commit/f1ea980cbc64af0a52d46649d86246a5e1e1a62a))

## [2.1.1](https://github.com/CruGlobal/.github/compare/v2.1.0...v2.1.1) (2026-08-26)


### Bug Fixes

* disable provenance attestations on candidate builds ([#468](https://github.com/CruGlobal/.github/issues/468)) ([c8574da](https://github.com/CruGlobal/.github/commit/c8574da4bdb6eade0d70fcc85df7baddcedeb012))

## [2.1.0](https://github.com/CruGlobal/.github/compare/v2.0.2...v2.1.0) (2026-08-25)


### Features

* support pre-release (stage-only) apps in build-candidate and promote ([#466](https://github.com/CruGlobal/.github/issues/466)) ([3f6a643](https://github.com/CruGlobal/.github/commit/3f6a64311368c9b696a74f793207b3317bd6d25f))

## [2.0.2](https://github.com/CruGlobal/.github/compare/v2.0.1...v2.0.2) (2026-08-25)


### Bug Fixes

* **cloudrun:** retry transient gRPC failures on the deploy path ([#459](https://github.com/CruGlobal/.github/issues/459)) ([1fcbb16](https://github.com/CruGlobal/.github/commit/1fcbb16b00a8efa08bd8626c7ab871d035c4328f))

## [2.0.1](https://github.com/CruGlobal/.github/compare/v2.0.0...v2.0.1) (2026-08-11)


### Bug Fixes

* dependabot auto-merge gate never arms on repos with &gt;100 lifetime alerts ([#449](https://github.com/CruGlobal/.github/issues/449)) ([918aad3](https://github.com/CruGlobal/.github/commit/918aad38538f537475964fa64e1c2db11d3fb053))
* **deploy-ecs:** reduce SSM API bursts causing Rate exceeded errors ([#448](https://github.com/CruGlobal/.github/issues/448)) ([a634c72](https://github.com/CruGlobal/.github/commit/a634c72baae1bfe5d5a1a219d4b908985723730e))

## [2.0.0](https://github.com/CruGlobal/.github/compare/v1.10.0...v2.0.0) (2026-08-07)


### ⚠ BREAKING CHANGES

* pipeline v2 — build once, promote the artifact ([#427](https://github.com/CruGlobal/.github/issues/427))

### Features

* pipeline v2 — build once, promote the artifact ([#427](https://github.com/CruGlobal/.github/issues/427)) ([06daf1f](https://github.com/CruGlobal/.github/commit/06daf1f1302ced3bb1f88f88c4c9f5493fc59ff0))

## [1.10.0](https://github.com/CruGlobal/.github/compare/v1.9.0...v1.10.0) (2026-08-05)


### Features

* add dependabot-auto-merge-security-patch reusable workflow ([#437](https://github.com/CruGlobal/.github/issues/437)) ([ccee50b](https://github.com/CruGlobal/.github/commit/ccee50b25e28d00c3949c69cca236e0ab3ad69aa))

## [1.9.0](https://github.com/CruGlobal/.github/compare/v1.8.1...v1.9.0) (2026-07-30)


### Features

* **aem-cloud-build:** add java-version input, default 11 ([#434](https://github.com/CruGlobal/.github/issues/434)) ([f4eccfe](https://github.com/CruGlobal/.github/commit/f4eccfe31cdbc8777ed5f9b59409f073d80a89e2))

## [1.8.1](https://github.com/CruGlobal/.github/compare/v1.8.0...v1.8.1) (2026-07-22)


### Bug Fixes

* **deploy:** post standard Datadog events instead of DORA product events ([#429](https://github.com/CruGlobal/.github/issues/429)) ([9ccbe73](https://github.com/CruGlobal/.github/commit/9ccbe73675120ec9361fa69e2e3f24d856a66c79))

## [1.8.0](https://github.com/CruGlobal/.github/compare/v1.1.0...v1.8.0) (2026-07-15)


### Bug Fixes

* **deploy:** replace removed 'deployment mark' with dora deployment; telemetry can no longer fail deploys ([36e3b29](https://github.com/CruGlobal/.github/commit/36e3b298c2d1b3a27d89f6dd39f429710ff1429c))
* **deploy:** replace removed 'deployment mark' with dora deployment; telemetry can't fail deploys ([e5e2483](https://github.com/CruGlobal/.github/commit/e5e248351243969f0e2004308bb7a417d5773862))
* **release-please:** exact-match tag rolling + bootstrap to 1.8.0 ([c409973](https://github.com/CruGlobal/.github/commit/c409973e315b5b14b0c51b57eb1493f3cb4e10c7))
* **release-please:** use exact ref match when rolling minor tag ([a4ded62](https://github.com/CruGlobal/.github/commit/a4ded62bb002374681cec7134b8a62e77aa8a84f))

## [1.1.0](https://github.com/CruGlobal/.github/compare/v1.0.0...v1.1.0) (2026-07-15)


### Features

* **deploy-cloudrun:** enable Datadog deploy tagging ([4d6eaa3](https://github.com/CruGlobal/.github/commit/4d6eaa3a00cbcaf7088f8628d3e17c5bd9d47aab))
* **deploy-cloudrun:** enable Datadog deploy tagging ([665700e](https://github.com/CruGlobal/.github/commit/665700ebd1473f24022e61e675f598ba9cc9b473))


### Bug Fixes

* **deploy-cloudrun:** preserve sidecar containers on deploy ([f988acb](https://github.com/CruGlobal/.github/commit/f988acb583bbebe9630d2fa3254d366bdc3c579a))
* **deploy-cloudrun:** preserve sidecar containers on deploy ([ed71724](https://github.com/CruGlobal/.github/commit/ed71724c9667b75db19de47cf9aee526de8c6b9a))
