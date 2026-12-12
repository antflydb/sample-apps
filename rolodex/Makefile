PORT ?= 8767

.PHONY: help build page serve test

help: ## Show these commands
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  make %-6s %s\n", $$1, $$2}'
	@echo "  variables: PORT=$(PORT)"

build: ## python3 build_static.py: package the models, Antfly and the entries into dist/
	python3 build_static.py

page: ## python3 build_static.py --assemble-only: refresh the page and the entries in dist/, keep the models
	python3 build_static.py --assemble-only

serve: ## python3 serve_static.py: serve dist/ on http://127.0.0.1:$(PORT)/
	python3 serve_static.py --port $(PORT)

test: ## node test_store.mjs: lookup checks against the real Antfly WASM database
	node test_store.mjs
