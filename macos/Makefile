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

# Distribution. `make dmg` makes a Developer ID signed disk image. `make dist NOTARY_PROFILE=<name>` also
# notarizes and staples the app and the image; <name> is a profile saved once with
# `xcrun notarytool store-credentials <name>`.
SIGN_IDENTITY ?= Developer ID Application
NOTARY_PROFILE ?=
VERSION = $(shell sed -n 's/^ *MARKETING_VERSION: *"\(.*\)"$$/\1/p' project.yml)
DIST = build/dist
DIST_APP = $(DIST)/Rain on Glass.app
DMG = build/Rain-on-Glass-$(VERSION).dmg

dmg: build
	rm -rf "$(DIST)" "$(DMG)" build/notarize.zip
	mkdir -p "$(DIST)"
	ditto "build/Rain on Glass.app" "$(DIST_APP)"
	codesign --force --options runtime --timestamp --sign "$(SIGN_IDENTITY)" "$(DIST_APP)"
	codesign --verify --strict --deep --verbose=2 "$(DIST_APP)"
	if [ -n "$(NOTARY_PROFILE)" ]; then \
		ditto -c -k --keepParent "$(DIST_APP)" build/notarize.zip && \
		xcrun notarytool submit build/notarize.zip --keychain-profile "$(NOTARY_PROFILE)" --wait && \
		xcrun stapler staple "$(DIST_APP)" && \
		rm -f build/notarize.zip; \
	fi
	ln -s /Applications "$(DIST)/Applications"
	hdiutil create -volname "Rain on Glass" -srcfolder "$(DIST)" -format UDZO -ov "$(DMG)"
	codesign --force --timestamp --sign "$(SIGN_IDENTITY)" "$(DMG)"
	if [ -n "$(NOTARY_PROFILE)" ]; then \
		xcrun notarytool submit "$(DMG)" --keychain-profile "$(NOTARY_PROFILE)" --wait && \
		xcrun stapler staple "$(DMG)" && \
		spctl --assess --type open --context context:primary-signature --verbose=2 "$(DMG)"; \
	else \
		echo "NOT NOTARIZED: $(DMG) is signed, but Gatekeeper blocks it on other Macs. Run: make dist"; \
	fi
	rm -rf "$(DIST)"

# `make dist` archives the app fresh from source, notarizes it through the Xcode account signed
# into this Mac (Xcode settings > accounts; no app-specific password or notarytool profile needed),
# staples the ticket, and packs the stapled app into a signed disk image. The disk image itself is
# not notarized: it mounts normally, and Gatekeeper assesses the stapled app inside on first launch.
dist: project
	rm -rf "$(DIST)" "$(DMG)" build/RainOnGlass.xcarchive build/notary-export
	mkdir -p "$(DIST)" build/notary-export
	xcodebuild -project RainOnGlass.xcodeproj -scheme RainOnGlass -configuration Release \
		-derivedDataPath $(DERIVED) -archivePath build/RainOnGlass.xcarchive archive
	xcodebuild -exportArchive -archivePath build/RainOnGlass.xcarchive \
		-exportPath build/notary-export -exportOptionsPlist export-options.plist -allowProvisioningUpdates
	for i in 1 2 3 4 5 6 7 8 9 10; do \
		xcodebuild -exportNotarizedApp -archivePath build/RainOnGlass.xcarchive \
			-exportPath build/notary-export && break; \
		echo "notarization still processing, waiting 60s ($$i/10)"; sleep 60; \
	done
	xcrun stapler validate "build/notary-export/Rain on Glass.app"
	ditto "build/notary-export/Rain on Glass.app" "$(DIST_APP)"
	codesign --verify --strict --deep --verbose=2 "$(DIST_APP)"
	ln -s /Applications "$(DIST)/Applications"
	hdiutil create -volname "Rain on Glass" -srcfolder "$(DIST)" -format UDZO -ov "$(DMG)"
	codesign --force --timestamp --sign "$(SIGN_IDENTITY)" "$(DMG)"
	spctl --assess --type execute --verbose=2 "$(DIST_APP)"
	rm -rf "$(DIST)"

clean:
	rm -rf "$(DERIVED)" build RainOnGlass.xcodeproj

.PHONY: project build test run dmg dist clean
