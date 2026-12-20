Pod::Spec.new do |s|
  s.name = 'OpenMapXOfflineArchive'
  s.version = '1.0.0'
  s.summary = 'Instance-scoped native offline archive and glyph store'
  s.description = 'Stores offline PMTiles archives, package records, and glyph assets per server origin outside WebView storage.'
  s.author = 'OpenMapX'
  s.homepage = 'https://github.com/OpenMapX/openmapx'
  s.license = 'AGPL-3.0-or-later'
  s.platforms = { :ios => '16.4' }
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.exclude_files = 'Tests/**/*'
  s.frameworks = 'Foundation'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.resource_bundles = { 'OpenMapXOfflineArchive_privacy' => ['PrivacyInfo.xcprivacy'] }
  s.swift_version = '5.9'
end
