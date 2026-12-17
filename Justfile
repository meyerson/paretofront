snapshot:
	python3 scripts/build_snapshot.py --output site/snapshot.json

build-worker:
	python3 scripts/build_worker.py

build: build-worker

serve:
	python3 -m http.server 8080 --directory site

test:
	python3 -m pytest -q

deploy:
	python3 scripts/deploy_cloudflare.py

refresh: snapshot build-worker
