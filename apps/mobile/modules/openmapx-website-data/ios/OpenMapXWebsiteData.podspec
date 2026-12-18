Pod::Spec.new do |s|
  s.name = 'OpenMapXWebsiteData'
  s.version = '1.0.0'
  s.summary = 'Remove website data from the phone WebView'
  s.author = 'OpenMapX'
  s.homepage = 'https://github.com/OpenMapX/openmapx'
  s.license = 'AGPL-3.0-or-later'
  s.platforms = { :ios => '16.4' }
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'WebKit'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.swift_version = '5.9'
end
