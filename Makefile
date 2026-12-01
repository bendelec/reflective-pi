ifeq ($(shell id -u),0)
PREFIX ?= /usr/local
else
PREFIX ?= $(HOME)/.local
endif
DESTDIR ?=

DIST := packages/coding-agent/dist
LIBDIR := $(DESTDIR)$(PREFIX)/lib/rxpi
BINDIR := $(DESTDIR)$(PREFIX)/bin
ASSETS := package.json README.md CHANGELOG.md theme assets export-html docs examples photon_rs_bg.wasm
NATIVE := packages/tui/native/linux/prebuilds

.PHONY: all install uninstall
all: node_modules/.package-lock.json
	npm --prefix packages/chord run build
	npm --prefix packages/coding-agent run build:binary

node_modules/.package-lock.json: package-lock.json package.json .npmrc $(wildcard packages/*/package.json)
	npm ci --ignore-scripts

# Install only: never build or install npm dependencies under sudo.
install:
	@set -eu; \
	test -x "$(DIST)/rxpi" || { echo 'Build rxpi first: make' >&2; exit 1; }; \
	bin="$(BINDIR)/rxpi"; link=../lib/rxpi/rxpi; \
	if [ -L "$$bin" ]; then \
	    test "$$(readlink "$$bin")" = "$$link" || { echo "Unexpected symlink: $$bin" >&2; exit 1; }; \
	elif [ -e "$$bin" ]; then \
	    echo "Refusing to replace existing $$bin" >&2; exit 1; \
	fi; \
	install -d "$(LIBDIR)/native/linux" "$(BINDIR)"; \
	cp -R $(foreach asset,$(ASSETS),"$(DIST)/$(asset)") "$(LIBDIR)/"; \
	cp -R "$(NATIVE)" "$(LIBDIR)/native/linux/"; \
	tmp=$$(mktemp "$(LIBDIR)/.rxpi.XXXXXX"); \
	trap 'rm -f "$$tmp"' EXIT; \
	install -m 0755 "$(DIST)/rxpi" "$$tmp"; \
	mv -fT "$$tmp" "$(LIBDIR)/rxpi"; \
	if [ ! -L "$$bin" ]; then ln -s "$$link" "$$bin"; fi

# Remove only what install created: our bin symlink and our lib directory.
uninstall:
	@set -eu; \
	bin="$(BINDIR)/rxpi"; link=../lib/rxpi/rxpi; \
	if [ -L "$$bin" ]; then \
	    test "$$(readlink "$$bin")" = "$$link" || { echo "Unexpected symlink: $$bin" >&2; exit 1; }; \
	    rm -f "$$bin"; \
	elif [ -e "$$bin" ]; then \
	    echo "Not an rxpi install symlink, leaving $$bin alone" >&2; exit 1; \
	fi; \
	if [ -d "$(LIBDIR)" ]; then \
	    test -e "$(LIBDIR)/rxpi" || { echo "Unexpected contents: $(LIBDIR)" >&2; exit 1; }; \
	    rm -rf "$(LIBDIR)"; \
	fi
