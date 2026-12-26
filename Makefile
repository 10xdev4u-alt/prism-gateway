.PHONY: install typecheck test start mock eval replay

install:
	npm install

typecheck:
	npm run typecheck

test:
	npm test

start:
	npm start

mock:
	MOCK_UPSTREAM=1 npm start

eval:
	npm run eval

replay:
	npm run replay -- --policy policies/routing.yaml
