# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

project('endless-control-linux', 'c', version: '2.0.0', default_options: ['c_std=c11', 'warning_level=2'])

gtk = dependency('gtk4', version: '>=4.10')  # GtkAlertDialog
webkit = dependency('webkitgtk-6.0')
soup = dependency('libsoup-3.0')
math = meson.get_compiler('c').find_library('m', required: false)

executable(
  'endless-control',
  'main.c',
  'settings.c',
  'assistant.c',
  'backend.c',
  'languages.c',
  dependencies: [gtk, webkit, soup, math],
  install: false,
)

glib = dependency('glib-2.0')
test('languages', executable('test-languages', 'test_languages.c', 'languages.c', dependencies: [glib], install: false))
