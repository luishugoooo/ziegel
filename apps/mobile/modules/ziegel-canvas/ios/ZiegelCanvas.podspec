Pod::Spec.new do |s|
  s.name = 'ZiegelCanvas'
  s.version = '0.1.0'
  s.summary = 'Native Apple PencilKit canvas editor for Ziegel notes'
  s.homepage = 'https://github.com/luishugoooo/ziegel'
  s.author = 'Ziegel'
  s.license = { :type => 'MPL-2.0' }
  s.source = { :git => s.homepage + '.git' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'PencilKit', 'UIKit', 'QuartzCore'
  s.source_files = '*.swift'
end
