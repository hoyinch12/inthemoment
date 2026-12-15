/*sends joystick x,y,button readings to the webpage at 115200 baud*/
const byte xPin = A0;
const byte yPin = A1;
const byte buttonPin = 2;

void setup(){
  Serial.begin(115200);
  pinMode(buttonPin, INPUT_PULLUP);
}

void loop(){
  Serial.print(analogRead(xPin));
  Serial.print(',');
  Serial.print(analogRead(yPin));
  Serial.print(',');
  Serial.println(digitalRead(buttonPin));

  delay(50);
}
