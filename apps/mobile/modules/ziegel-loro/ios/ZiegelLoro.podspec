Pod::Spec.new do |s|
  s.name           = 'ZiegelLoro'
  s.version        = '0.1.0'
  s.summary        = 'Native Loro CRDT bindings for Ziegel'
  s.homepage       = 'https://ziegel.app'
  s.license        = 'MPL-2.0'
  s.author         = 'Ziegel'
  s.platform       = :ios, '16.4'
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.source_files   = '**/*.swift'
  s.dependency 'ExpoModulesCore'
end
