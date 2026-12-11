XCODEBUILD = xcodebuild -project RainOnGlass.xcodeproj -scheme RainOnGlass -derivedDataPath $(DERIVED)
DERIVED ?= $(HOME)/Library/Developer/Xcode/DerivedData/RainOnGlass-make

project:
	xcodegen

build: project
	$(XCODEBUILD) -configuration Release build
	mkdir -p build
	rm -rf "build/Rain on Glass.app"
	ditto "$(DERIVED)/Build/Products/Release/Rain on Glass.app" "build/Rain on Glass.app"

test: project
	mkdir -p build/artifacts
	$(XCODEBUILD) -configuration Debug test; status=$$?; mkdir -p build/artifacts; cp "$$TMPDIR/RainOnGlassTests/"*.jpg build/artifacts/ 2>/dev/null || true; cp "$$TMPDIR/RainOnGlassTests/"*.png build/artifacts/ 2>/dev/null || true; rm -rf build/artifacts/ui; cp -R "$$TMPDIR/RainOnGlassTests/ui" build/artifacts/ui 2>/dev/null || true; exit $$status

run: build
	open "build/Rain on Glass.app"

clean:
	rm -rf "$(DERIVED)" build RainOnGlass.xcodeproj

.PHONY: project build test run clean
