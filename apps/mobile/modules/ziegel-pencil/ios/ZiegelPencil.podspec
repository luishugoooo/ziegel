Pod::Spec.new do |s|
  s.name = 'ZiegelPencil'
  s.version = '0.1.0'
  s.summary = 'Apple Pencil gestures for the Ziegel reader'
  s.homepage = 'https://github.com/luishugoooo/ziegel'
  s.author = 'Ziegel'
  s.license = { :type => 'Proprietary' }
  s.source = { :git => s.homepage + '.git' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
