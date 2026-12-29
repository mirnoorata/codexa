.DEFAULT_GOAL := native

.PHONY: standalone test-standalone
standalone: native
test-standalone: test-native

.PHONY: compatibility test-compatibility
compatibility:
	bun ic/build.ts

test-compatibility: compatibility
	bun ic/test.ts

# Native IC builds do not use package.json, npm, Bun, or the JS bindings.
IC_SDK_ROOT ?= $(HOME)/.instacalc/sdk
.PHONY: native test-ic test-native package-native
native package-native:
	IC_SDK_ROOT="$(IC_SDK_ROOT)" IC_CC="$(CC)" CC=cc "$(IC_SDK_ROOT)/bin/ic-sdk" run ic/build.ic "$$PWD" $(if $(filter package-native,$@),package)

test-ic: native
	CC=cc "$(IC_SDK_ROOT)/bin/ic-sdk" run ic/test_contract.ic

test-native: test-ic
	python3 ic/test_native.py

.PHONY: test-isolated
test-isolated: native
	python3 -B ic/test_isolation.py
