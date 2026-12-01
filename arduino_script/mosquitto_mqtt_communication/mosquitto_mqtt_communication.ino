#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <esp_log.h>
#include <ArduinoJson.h>
#include <string.h>

// Setup for Received and Transmit PIN
#define RXD2 44
#define TXD2 43

// WiFi Setup
const char* ssid = "YOUR WIFI NAME";
const char* password = "YOUR WIFI PASSWORD";

// Mosquitto broker Setup
const char* mqtt_server = "YOUR MQTT SERVER IP ADDRESS"; // need to change to your ip address of mqtt server
const char* mqtt_user = "YOUR MQTT USERNAME";
const char* mqtt_pass = "YOUR MQTT PASSWORD";
const int   mqtt_port   = 0; // TLS port, change to your mqtt server port

// Secure WiFi client
WiFiClient esp32s3Client;
PubSubClient client(esp32s3Client);

void connectMosquittoMQTT(){
  Serial.println("Connecting to MQTT...");

  client.setBufferSize(512);
  client.setServer(mqtt_server, 1883);

  int attempts = 0;

  while(!client.connected() && attempts < 10){
    Serial.print("Connecting to Mosquitto...");
    
    if(client.connect("ESP32S3Client", mqtt_user, mqtt_pass)){
      Serial.println("MQTT CONNECTED!");
      client.subscribe("firebomba/room/1/pump/command");
      client.subscribe("firebomba/room/1/alarm/command", 1);

    }else{
      Serial.print("\nFAILED, rc= ");

      if(client.state() == -2){
        Serial.println("MQTT_CONNECT_FAILED, Network failed.");

      }else if(client.state() == -4){
        Serial.println("MQTT_CONNECTED_TIMEOUT, Broker didn't respond.");

      }else{
        Serial.println(client.state());
      }

      delay(2000);
      attempts++;
    }
  }
}

void connectWifi(){
  Serial.println();
  Serial.println("Starting WiFi Connection...");

  WiFi.begin(ssid, password);
  int wifi_attempts = 0;

  while(WiFi.status() != WL_CONNECTED){
    delay(500);
    Serial.print(".");
    wifi_attempts++;

    if(wifi_attempts > 20){
      Serial.println("\nConnection Failed!!!");
      break;
    }
  }

  if(WiFi.status() == WL_CONNECTED){
    Serial.println("\nWiFi Connected!");
    Serial.print("IP: ");
    Serial.println(WiFi.localIP());
    connectMosquittoMQTT();
  }
}

// Receive remote pump commands and risk-engine alarm commands.
void manualControlMessage(char* topic, byte* payload, unsigned int length) {
  String msg = "";

  // Read MQTT payload
  for (int i = 0; i < length; i++) {
    msg += (char)payload[i];
  }

  Serial.print("MQTT Received: ");
  Serial.println(msg);

  // Create JSON document
  JsonDocument doc;

  // Parse JSON
  DeserializationError error = deserializeJson(doc, msg);

  if (error) {
    Serial.print("JSON parsing failed: ");
    Serial.println(error.c_str());
    return;
  }

  // The LED and buzzer are wired to the Arduino Uno. Forward risk alarm
  // commands over the existing serial link, separately from pump commands.
  if (strcmp(topic, "firebomba/room/1/alarm/command") == 0) {
    const char* alarmCommand = doc["command"] | "";
    if (strcmp(alarmCommand, "ON") == 0) {
      Serial2.println("Risk:CRITICAL");
    } else if (strcmp(alarmCommand, "OFF") == 0) {
      Serial2.println("Risk:CLEAR");
    } else {
      Serial.println("Invalid alarm command!");
    }
    return;
  }
  if (strcmp(topic, "firebomba/room/1/pump/command") != 0) return;

  // Get command from JSON
  int command = doc["command"];

  Serial.print("Command: ");
  Serial.println(command);

  // Convert command to Pump:ON / Pump:OFF
  if (command == 1) {

    Serial.println("Sending to Arduino: Pump:ON");
    Serial2.println("Pump:ON");

  } 
  else if (command == 0) {

    Serial.println("Sending to Arduino: Pump:OFF");
    Serial2.println("Pump:OFF");

  } 
  else {

    Serial.println("Invalid pump command!");
  }
}

// Publish timing: a full reading every 5 seconds (heartbeat and history),
// plus straight away when the flame value changes, so a fire does not wait
// for the next 5-second slot. minFlameEventGap stops a flickering IR flame
// sensor from flooding the broker.
unsigned long lastPublishTime = 0;
const unsigned long publishInterval = 5000;  // 5 seconds
const unsigned long minFlameEventGap = 250;  // ms between change-triggered publishes
String lastFlameSent = "";                   // last flame payload published

// Define variables to store the publish messages
String serialData = "";
String sensorPayload = "";
String flamePayload = ""; // separate flame detect publish
String alertPayload = "";
String lastAlertSent = "";
bool alertActive = false;

void setup() {
  Serial.begin(115200);
  esp_log_level_set("*", ESP_LOG_NONE);
  delay(3000);

  Serial.println("ESP32S3 Booting...");
  Serial.println("build: " __DATE__ " " __TIME__);
  Serial.println("--------------------------------");

  connectWifi();

  // Initialise Serial 2 for communicate and send messages to Arduino Uno
  Serial2.begin(9600, SERIAL_8N1, RXD2, TXD2);
  Serial.println("Waiting Arduino data...");

  // Set call back for active the regarding function when received mqtt messages from subscribe topic
  client.setCallback(manualControlMessage); 
}

void loop() {
  // Reconnect WIFI if lost connection
  if(WiFi.status() != WL_CONNECTED){
    Serial.println("WiFi lost connection. Reconnecting...");
    connectWifi();
    return; // stop loop until WiFi connected
  }

  // Reconnect Mosquitto MQTT
  if(!client.connected()){
    connectMosquittoMQTT();
  }
  client.loop();

  // Read Serial data only
  while (Serial2.available()) {
    char c = Serial2.read();

    if (c == '\n') {
      Serial.println("Data from Arduino:");
      Serial.println(serialData);
      
      // The Uno reports each LED/buzzer change as Alarm:OFF or Alarm:ON:<source>.
      if (serialData.startsWith("Alarm:")) {
        String alarm = serialData.substring(6);
        alarm.trim();
        int sep = alarm.indexOf(':');
        String state = sep < 0 ? alarm : alarm.substring(0, sep);
        String source = sep < 0 ? "" : alarm.substring(sep + 1);

        String alarmPayload = "{\"state\":\"" + state + "\"";
        if (source != "") alarmPayload += ",\"source\":\"" + source + "\"";
        alarmPayload += "}";

        client.publish("firebomba/room/1/alarm/status", alarmPayload.c_str());
        serialData = "";
        continue;
      }

      if (serialData.startsWith("WaterPump:")) {
        String pumpState = serialData.substring(10);
        pumpState.trim();

        String pumpPayload = "{";

        // ON and OFF are both successful state changes reported by the Uno.
        if (pumpState == "ON") {
          pumpPayload += "\"status\":\"SUCCEEDED\",";
          pumpPayload += "\"state\": 1";

        }else if (pumpState == "OFF") {
          pumpPayload += "\"status\":\"SUCCEEDED\",";
          pumpPayload += "\"state\": 0";

        }else{
          pumpPayload += "\"status\":\"FAILED\",";
          pumpPayload += "\"state\": 0";
        }

        pumpPayload += "}";

        Serial.println("Publishing water pump status:");
        Serial.println(pumpPayload);

        client.publish("firebomba/room/1/pump/status", pumpPayload.c_str());

        serialData = "";
        continue;
      }

      // Parse sensor values
      String flame  = getValue(serialData, "Flame:");
      String temp   = getValue(serialData, "Temp:");
      String humid  = getValue(serialData, "Humid:");
      String smoke  = getValue(serialData, "Smoke:");
      String co     = getValue(serialData, "CO:");

      // Build JSON store sensor readings
      sensorPayload = "{";
      sensorPayload += "\"deviceId\":\"ESP32_ROOM_01\",";
      sensorPayload += "\"roomId\":\"1\",";
      sensorPayload += "\"flame_detected\":" + flame + ",";
      sensorPayload += "\"temperature\":" + temp + ",";
      sensorPayload += "\"humidity\":" + humid + ",";
      sensorPayload += "\"smoke\":" + smoke + ",";
      sensorPayload += "\"co\":" + co;
      sensorPayload += "}";

      if(flame == "0" || flame == "1"){
        flamePayload = "{\"flame_detected\":" + flame + "}";
      }else{
        flamePayload = "";
      }

      // Parse alert messages
      String flameAlert = getValue(serialData, "FlameAlert:");
      String temperatureAlert = getValue(serialData, "TemperatureAlert:");
      String smokeAlert = getValue(serialData, "SmokeAlert:");
      String coAlert = getValue(serialData, "COAlert:");

      // Combine all the warning title in an array list
      String alertList = "";

      // Add alerts only if exist
      if (flameAlert != "") {
        if (alertList != "") alertList += ",";
        alertList += "\"" + flameAlert + "\"";
      }

      if (temperatureAlert != "") {
        if (alertList != "") alertList += ",";
        alertList += "\"" + temperatureAlert + "\"";
      }

      if (smokeAlert != "") {
        if (alertList != "") alertList += ",";
        alertList += "\"" + smokeAlert + "\"";
      }

      if (coAlert != "") {
        if (alertList != "") alertList += ",";
        alertList += "\"" + coAlert + "\"";
      }

      // Build JSON store alert notification messages
      if (alertList != "")
      {
        alertPayload = "{";
        alertPayload += "\"roomId\":1,";
        alertPayload += "\"warningTitles\":[" + alertList + "]";
        alertPayload += "}";
      } else {
        alertPayload = "";
      }

      serialData = ""; // clear buffer
    } else {
      serialData += c;
    }
  }

  // Publish every 5 seconds, or straight away when the flame value changes
  unsigned long now = millis();
  bool flameChanged = flamePayload != "" && flamePayload != lastFlameSent
                      && now - lastPublishTime >= minFlameEventGap;

  if ((now - lastPublishTime >= publishInterval || flameChanged) && sensorPayload != "") {
    lastPublishTime = now;

    Serial.println(flameChanged ? "Flame changed, publishing now:" : "Publishing sensor readings to MQTT:");
    Serial.println(sensorPayload);
    client.publish("firebomba/room/1/sensor-data", sensorPayload.c_str());

    if(flamePayload != ""){
      client.publish("firebomba/room/1/flame", flamePayload.c_str());
      lastFlameSent = flamePayload;
    }
  }

  // Only publish when alert is NEW (not same as last one)
  if (alertPayload != "" && alertPayload != lastAlertSent)
  {
    Serial.println("NEW ALERT → Publishing once:");
    Serial.println(alertPayload);

    client.publish("firebomba/room/1/alerts", alertPayload.c_str());

    lastAlertSent = alertPayload;  // remember last sent alert
    alertActive = true;
  }

  // Reset when fire cleared
  if (alertPayload == "" && alertActive)
  {
    Serial.println("Alert cleared");

    lastAlertSent = "";  // allow future alerts again
    alertActive = false;
  }

}

// Function for read the sensor values
String getValue(String data, String key) {
  int start = data.indexOf(key);
  if (start == -1) return "";

  start += key.length();
  int end = data.indexOf(",", start);
  if (end == -1) end = data.length();

  return data.substring(start, end);
}

