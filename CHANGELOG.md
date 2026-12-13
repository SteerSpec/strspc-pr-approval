# Changelog

## [1.5.1](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.5.0...v1.5.1) (2026-12-12)


### Bug Fixes

* **merge:** merge an unstable PR when only the approvers' own runs explain it ([#81](https://github.com/SteerSpec/strspc-pr-approval/issues/81)) ([9d9ac97](https://github.com/SteerSpec/strspc-pr-approval/commit/9d9ac97aef9c83254a490a8cf6c2f3caace98eb7))

## [1.5.0](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.4.3...v1.5.0) (2026-12-12)


### Features

* **policy:** resolve realm-prefixed rule IDs through the realm's dependencies ([#75](https://github.com/SteerSpec/strspc-pr-approval/issues/75)) ([fbae5f3](https://github.com/SteerSpec/strspc-pr-approval/commit/fbae5f34fa47182a3c02dfacb26fa8417af3d684))


### Bug Fixes

* **policy:** keep ref case when caching and checking realm dependencies ([#76](https://github.com/SteerSpec/strspc-pr-approval/issues/76)) ([a73b9fa](https://github.com/SteerSpec/strspc-pr-approval/commit/a73b9fabdddbf8c5fe41ffba0c5aaa7a639a6184))

## [1.4.3](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.4.2...v1.4.3) (2026-12-11)


### Bug Fixes

* **action:** shorten the description to fit the Marketplace limit ([#70](https://github.com/SteerSpec/strspc-pr-approval/issues/70)) ([c825f1c](https://github.com/SteerSpec/strspc-pr-approval/commit/c825f1ccf4249b8a826de99b139ea8ed6eb05b1c))
* **backtest:** mark local sources with a name GitHub cannot have ([#68](https://github.com/SteerSpec/strspc-pr-approval/issues/68)) ([1f23df4](https://github.com/SteerSpec/strspc-pr-approval/commit/1f23df41cadf71bd9f56cc86b9fa0f868e8e6950))
* **backtest:** read a remote extends from GitHub at its pinned ref ([#67](https://github.com/SteerSpec/strspc-pr-approval/issues/67)) ([cfa1356](https://github.com/SteerSpec/strspc-pr-approval/commit/cfa1356919f0d8012d57639368eb8c84c3b8a309))
* **e2e:** feed the scenario-name check from a here-string ([#66](https://github.com/SteerSpec/strspc-pr-approval/issues/66)) ([f4cfb86](https://github.com/SteerSpec/strspc-pr-approval/commit/f4cfb86f90526f3a1061c785b02a8d61d4ff06ca))

## [1.4.2](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.4.1...v1.4.2) (2026-12-11)


### Bug Fixes

* **rollout:** do not read gh's 404 body as the file ([#56](https://github.com/SteerSpec/strspc-pr-approval/issues/56)) ([3cb82b5](https://github.com/SteerSpec/strspc-pr-approval/commit/3cb82b56348a16aa1419302b30e812d166504a09))
* **template:** guard the check_run path against fork PRs, and pin our preset to its commit ([#57](https://github.com/SteerSpec/strspc-pr-approval/issues/57)) ([fb5baa9](https://github.com/SteerSpec/strspc-pr-approval/commit/fb5baa97c8dae070e1e192a47cc73cc8a650886e))

## [1.4.1](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.4.0...v1.4.1) (2026-12-10)


### Bug Fixes

* **release:** move the major tag whenever it lags the latest release ([#49](https://github.com/SteerSpec/strspc-pr-approval/issues/49)) ([beabea5](https://github.com/SteerSpec/strspc-pr-approval/commit/beabea51a83f54d7c0df6d638e931e4e7a563fe8))

## [1.4.0](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.3.0...v1.4.0) (2026-12-03)


### Features

* **preset:** trust pleberre's merges on promotions ([#45](https://github.com/SteerSpec/strspc-pr-approval/issues/45)) ([0f2d535](https://github.com/SteerSpec/strspc-pr-approval/commit/0f2d53581be65f028e3071fe73beb27a92582a7b))

## [1.3.0](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.2.0...v1.3.0) (2026-12-03)


### Features

* **promotion:** accept a trusted merger's merge in place of an approval ([#40](https://github.com/SteerSpec/strspc-pr-approval/issues/40)) ([2e9c009](https://github.com/SteerSpec/strspc-pr-approval/commit/2e9c00913e19a0111ef80f60c601520067d179bf))


### Bug Fixes

* **checks:** ignore this job's runs from the default branch's workflow copy ([#39](https://github.com/SteerSpec/strspc-pr-approval/issues/39)) ([69c201d](https://github.com/SteerSpec/strspc-pr-approval/commit/69c201d7d347618150b7d4399582fbbc9ce3ae56))

## [1.2.0](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.1.0...v1.2.0) (2026-11-26)


### Features

* sweep the open PRs on a schedule when their re-trigger never came ([#24](https://github.com/SteerSpec/strspc-pr-approval/issues/24)) ([336967e](https://github.com/SteerSpec/strspc-pr-approval/commit/336967e9c1a9e4cb37076b741ca5969d22cf071e))

## [1.1.0](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.0.1...v1.1.0) (2026-11-26)


### Features

* let Copilot's latest review veto an approval ([#19](https://github.com/SteerSpec/strspc-pr-approval/issues/19)) ([29d9288](https://github.com/SteerSpec/strspc-pr-approval/commit/29d92883a257f43e7f57d64363b8a78a65c6f5f9))

## [1.0.1](https://github.com/SteerSpec/strspc-pr-approval/compare/v1.0.0...v1.0.1) (2026-11-16)


### Bug Fixes

* an empty companion-workflow means the default, 'off' disables it ([#10](https://github.com/SteerSpec/strspc-pr-approval/issues/10)) ([3ac2f3b](https://github.com/SteerSpec/strspc-pr-approval/commit/3ac2f3b940effae3495cef61f2ab725b2c7d38ac))
* identify strspc-pr-review's job by its run, not its name alone ([#9](https://github.com/SteerSpec/strspc-pr-approval/issues/9)) ([a9e928b](https://github.com/SteerSpec/strspc-pr-approval/commit/a9e928b109623163fc84e4a3d7627b43447c7946))
* ignore strspc-pr-review's unfinished auto-approve check ([#7](https://github.com/SteerSpec/strspc-pr-approval/issues/7)) ([76abeec](https://github.com/SteerSpec/strspc-pr-approval/commit/76abeec4c3d858592c27ae09f40f8ac5ce4b9c4c))

## 1.0.0 (2026-11-10)


### Features

* policy-driven approval and merge of promotion, release and bot PRs ([9607c5c](https://github.com/SteerSpec/strspc-pr-approval/commit/9607c5c5d8cacbe8adc12cc61263e9d9f44b8acc))
* policy-driven approval and merge of promotion, release and bot PRs ([754d3fc](https://github.com/SteerSpec/strspc-pr-approval/commit/754d3fc3ee1029ee61b91794f53f3947d27db28d))


### Bug Fixes

* address Copilot review on merge, re-reads and rule states ([ab818f3](https://github.com/SteerSpec/strspc-pr-approval/commit/ab818f3562abd83e7c000a86dc7b0e1461a8832c))
* address second Copilot review on merge-time revalidation ([be64f11](https://github.com/SteerSpec/strspc-pr-approval/commit/be64f118cf4839852c7ef7ef2dfc9ea7a04725c2))
* anchor the approval marker and fail closed on a malformed one ([005f05e](https://github.com/SteerSpec/strspc-pr-approval/commit/005f05ec5948754e7880ba2fa3143cce438c487e))
* refuse release PRs that are behind their base ([fa050d7](https://github.com/SteerSpec/strspc-pr-approval/commit/fa050d7b589a09c52ed3744590ae3754960a32fc))
* scope withdrawals to marked approvals, withdraw on retarget, prove custom commits ([a7d6e63](https://github.com/SteerSpec/strspc-pr-approval/commit/a7d6e633cbc6dbc25d07b6b6a59b25c4ab7a51d0))
* wait for mergeability after approving, accept cancelled checks, pin first release to 1.0.0 ([edbe653](https://github.com/SteerSpec/strspc-pr-approval/commit/edbe65391cae439361317ac7fec43f37235c7085))
