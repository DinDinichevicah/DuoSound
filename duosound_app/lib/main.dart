import 'dart:convert';
import 'dart:ui';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show rootBundle;

void main() {
  runApp(const DuoSoundApp());
}

class DesignSettings {
  final Color background;
  final Color accent;
  final Color text;
  final double cornerRadius;
  final double glassOpacity;
  final double fontSize;

  const DesignSettings({
    required this.background,
    required this.accent,
    required this.text,
    required this.cornerRadius,
    required this.glassOpacity,
    required this.fontSize,
  });

  // Превращает строку вида "#RRGGBB" в цвет.
  static Color _hex(String value) {
    final clean = value.replaceFirst('#', '');
    return Color(int.parse('FF$clean', radix: 16));
  }

  factory DesignSettings.fromJson(Map<String, dynamic> json) {
    return DesignSettings(
      background: _hex(json['backgroundColor'] as String),
      accent: _hex(json['accentColor'] as String),
      text: _hex(json['textColor'] as String),
      cornerRadius: (json['cornerRadius'] as num).toDouble(),
      glassOpacity: (json['glassOpacity'] as num).toDouble(),
      fontSize: (json['fontSize'] as num).toDouble(),
    );
  }

  static Future<DesignSettings> load() async {
    final raw = await rootBundle.loadString('assets/theme.json');
    return DesignSettings.fromJson(jsonDecode(raw) as Map<String, dynamic>);
  }
}

class DuoSoundApp extends StatelessWidget {
  const DuoSoundApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      home: FutureBuilder<DesignSettings>(
        future: DesignSettings.load(),
        builder: (context, snapshot) {
          if (!snapshot.hasData) {
            return const Scaffold(body: Center(child: CircularProgressIndicator()));
          }
          return HomeScreen(settings: snapshot.data!);
        },
      ),
    );
  }
}

class HomeScreen extends StatelessWidget {
  final DesignSettings settings;

  const HomeScreen({super.key, required this.settings});

  @override
  Widget build(BuildContext context) {
    final s = settings;
    return Scaffold(
      backgroundColor: s.background,
      body: Center(
        child: ClipRRect(
          borderRadius: BorderRadius.circular(s.cornerRadius),
          child: BackdropFilter(
            filter: ImageFilter.blur(sigmaX: 20, sigmaY: 20),
            child: Container(
              width: 280,
              padding: const EdgeInsets.all(24),
              color: Colors.white.withOpacity(s.glassOpacity),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    'DuoSound',
                    style: TextStyle(
                      color: s.text,
                      fontSize: s.fontSize + 8,
                      fontWeight: FontWeight.bold,
                    ),
                  ),
                  const SizedBox(height: 12),
                  Text(
                    'Заготовка работает',
                    style: TextStyle(color: s.text, fontSize: s.fontSize),
                  ),
                  const SizedBox(height: 20),
                  Container(
                    width: 64,
                    height: 64,
                    decoration: BoxDecoration(
                      color: s.accent,
                      borderRadius: BorderRadius.circular(s.cornerRadius),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
